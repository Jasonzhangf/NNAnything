//! S1-A2 unified reasoning IR: CandidateIR / GoalCond / 16-slot scale-normalized
//! permutation-invariant neighborhood aggregation.
//!
//! Slot contract (docs/implementation/shared-core-nnbin-v2-and-flywheel.md §3.2):
//! - 0 schema role coverage (matched schema role bits / requested bits, 0 when empty)
//! - 1 modal/dialog region; 2 titlebar region; 3 sidebar region; 4 content region or
//!   focused/active element (from `container_id` class table plus reserved role bit 41)
//! - 5..8 directional neighbor counts (left, right, up, down): min(count, 8) / 8
//! - 9..12 directional mean area ratio (left, right, up, down): clip(mean, 0, 2) / 2
//! - 13..15 mean center distance / container diagonal for left, right, vertical neighbors
//!
//! All geometry is relative to the normalized container. Aggregates use canonical sorted
//! sums so any candidate-order permutation is bitwise identical.

use std::fmt;

pub const NEIGHBORHOOD_DIM: usize = 16;
pub const SLOT_SCHEMA_COVERAGE: usize = 0;
pub const SLOT_MODAL_CONTAINER: usize = 1;
pub const SLOT_TITLEBAR_CONTAINER: usize = 2;
pub const SLOT_SIDEBAR_CONTAINER: usize = 3;
pub const SLOT_CONTENT_CONTAINER: usize = 4;
pub const SLOT_LEFT_COUNT: usize = 5;
pub const SLOT_RIGHT_COUNT: usize = 6;
pub const SLOT_UP_COUNT: usize = 7;
pub const SLOT_DOWN_COUNT: usize = 8;
pub const SLOT_LEFT_AREA_RATIO: usize = 9;
pub const SLOT_RIGHT_AREA_RATIO: usize = 10;
pub const SLOT_UP_AREA_RATIO: usize = 11;
pub const SLOT_DOWN_AREA_RATIO: usize = 12;
pub const SLOT_LEFT_DISTANCE: usize = 13;
pub const SLOT_RIGHT_DISTANCE: usize = 14;
pub const SLOT_VERTICAL_DISTANCE: usize = 15;
/// Region masks for slots 1..4, derived from the existing `container_id` field only.
const REGION_MODAL: u8 = 0b0001;
const REGION_TITLEBAR: u8 = 0b0010;
const REGION_SIDEBAR: u8 = 0b0100;
const REGION_CONTENT: u8 = 0b1000;

/// Static container -> region classification. Unknown containers yield mask 0 (fail closed).
const CONTAINER_REGION_TABLE: &[(&str, u8)] = &[
    ("modal", REGION_MODAL),
    ("sheet", REGION_MODAL),
    ("header", REGION_TITLEBAR),
    ("titlebar", REGION_TITLEBAR),
    ("sidebar", REGION_SIDEBAR),
    ("left_panel", REGION_SIDEBAR),
    ("right_panel", REGION_SIDEBAR),
    ("document", REGION_CONTENT),
    ("detail", REGION_CONTENT),
    ("display", REGION_CONTENT),
    ("form", REGION_CONTENT),
    ("list", REGION_CONTENT),
    ("keypad", REGION_CONTENT),
    ("results_new", REGION_CONTENT),
    ("results_old", REGION_CONTENT),
    ("search_form", REGION_CONTENT),
    ("status_footer", REGION_CONTENT),
];

/// Reserved role bit: the domain adapter marks the currently focused/active element.
pub const ROLE_BIT_FOCUSED_ACTIVE: u32 = 41;

fn container_region(container_id: &str) -> u8 {
    CONTAINER_REGION_TABLE
        .iter()
        .find(|(name, _)| *name == container_id)
        .map(|(_, mask)| *mask)
        .unwrap_or(0)
}
/// Diagonal of the container-normalized unit square.
pub const CONTAINER_DIAGONAL: f64 = std::f64::consts::SQRT_2;

#[derive(Debug, Clone, PartialEq)]
pub enum IrError {
    AttrMaskLenMismatch { attr_len: usize, mask_len: usize },
    NonFiniteAttr { index: usize },
    NonFiniteBox { axis: usize },
    DegenerateBox { axis: usize },
    BoxOutOfContainerRange { axis: usize },
    NonFiniteGoal { index: usize },
    InvalidPoolMember { index: usize, source: Box<IrError> },
}

impl fmt::Display for IrError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for IrError {}

#[derive(Debug, Clone, PartialEq)]
pub struct CandidateIR {
    pub cand_id: String,
    pub role_bits: u64,
    pub attr_vec: Vec<f64>,
    pub missing_mask: Vec<bool>,
    pub norm_box: [f64; 4],
    pub container_id: String,
    pub legal_ops: Vec<String>,
}

impl CandidateIR {
    pub fn new(
        cand_id: &str,
        role_bits: u64,
        attr_vec: Vec<f64>,
        missing_mask: Vec<bool>,
        norm_box: [f64; 4],
        container_id: &str,
        legal_ops: Vec<String>,
    ) -> Result<Self, IrError> {
        let candidate = Self {
            cand_id: cand_id.to_string(),
            role_bits,
            attr_vec,
            missing_mask,
            norm_box,
            container_id: container_id.to_string(),
            legal_ops,
        };
        candidate.validate()?;
        Ok(candidate)
    }

    pub fn validate(&self) -> Result<(), IrError> {
        if self.attr_vec.len() != self.missing_mask.len() {
            return Err(IrError::AttrMaskLenMismatch {
                attr_len: self.attr_vec.len(),
                mask_len: self.missing_mask.len(),
            });
        }
        for (index, value) in self.attr_vec.iter().enumerate() {
            if !self.missing_mask[index] && !value.is_finite() {
                return Err(IrError::NonFiniteAttr { index });
            }
        }
        validate_box(&self.norm_box)?;
        Ok(())
    }

    /// Explicit missing mask: unobserved attributes stay absent and are never filled with 0/false.
    pub fn attr_value(&self, index: usize) -> Option<f64> {
        if index >= self.attr_vec.len() || self.missing_mask[index] {
            return None;
        }
        Some(self.attr_vec[index])
    }

    pub fn center(&self) -> (f64, f64) {
        (
            self.norm_box[0] + self.norm_box[2] / 2.0,
            self.norm_box[1] + self.norm_box[3] / 2.0,
        )
    }

    pub fn area(&self) -> f64 {
        self.norm_box[2] * self.norm_box[3]
    }

    /// Neighbors: same container, shared legal op, distinct candidate id.
    pub fn is_neighbor_of(&self, other: &CandidateIR) -> bool {
        other.cand_id != self.cand_id
            && other.container_id == self.container_id
            && other
                .legal_ops
                .iter()
                .any(|op| self.legal_ops.iter().any(|own| own == op))
    }

    pub fn neighborhood(
        &self,
        pool: &[CandidateIR],
        goal: &GoalCond,
    ) -> Result<[f64; NEIGHBORHOOD_DIM], IrError> {
        self.validate()?;
        goal.validate()?;
        for (index, member) in pool.iter().enumerate() {
            member.validate().map_err(|source| IrError::InvalidPoolMember {
                index,
                source: Box::new(source),
            })?;
        }
        let mut slots = [0.0f64; NEIGHBORHOOD_DIM];
        semantic_slots(self, goal.schema_role_bits, &mut slots[0..5]);
        neighborhood_slots(self, pool, &mut slots[SLOT_LEFT_COUNT..]);
        slots.iter_mut().for_each(|slot| {
            *slot = slot.clamp(0.0, 1.0);
        });
        Ok(slots)
    }
}

fn validate_box(norm_box: &[f64; 4]) -> Result<(), IrError> {
    for (axis, value) in norm_box.iter().enumerate() {
        if !value.is_finite() {
            return Err(IrError::NonFiniteBox { axis });
        }
    }
    for axis in 0..2 {
        if norm_box[axis] < 0.0 || norm_box[axis] > 1.0 {
            return Err(IrError::BoxOutOfContainerRange { axis });
        }
    }
    for axis in 2..4 {
        if norm_box[axis] <= 0.0 {
            return Err(IrError::DegenerateBox { axis });
        }
        if norm_box[axis] > 1.0 {
            return Err(IrError::BoxOutOfContainerRange { axis });
        }
    }
    if norm_box[0] + norm_box[2] > 1.0 || norm_box[1] + norm_box[3] > 1.0 {
        let axis = if norm_box[0] + norm_box[2] > 1.0 { 0 } else { 1 };
        return Err(IrError::BoxOutOfContainerRange { axis });
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq)]
pub struct GoalCond {
    pub goal_vec: [f64; NEIGHBORHOOD_DIM],
    pub schema_role_bits: u64,
}

impl GoalCond {
    pub fn new(
        goal_vec: [f64; NEIGHBORHOOD_DIM],
        schema_role_bits: u64,
    ) -> Result<Self, IrError> {
        let goal = Self {
            goal_vec,
            schema_role_bits,
        };
        goal.validate()?;
        Ok(goal)
    }

    pub fn validate(&self) -> Result<(), IrError> {
        for (index, value) in self.goal_vec.iter().enumerate() {
            if !value.is_finite() {
                return Err(IrError::NonFiniteGoal { index });
            }
        }
        Ok(())
    }
}

/// Slots 0..4: schema match rate plus four container/focus reference bits.
fn semantic_slots(candidate: &CandidateIR, schema_role_bits: u64, out: &mut [f64]) {
    let requested = schema_role_bits.count_ones();
    out[SLOT_SCHEMA_COVERAGE] = if requested == 0 {
        0.0
    } else {
        (schema_role_bits & candidate.role_bits).count_ones() as f64 / requested as f64
    };
    let region = container_region(&candidate.container_id);
    let focused = (candidate.role_bits >> ROLE_BIT_FOCUSED_ACTIVE) & 1 == 1;
    out[SLOT_MODAL_CONTAINER] = f64::from(region & REGION_MODAL != 0);
    out[SLOT_TITLEBAR_CONTAINER] = f64::from(region & REGION_TITLEBAR != 0);
    out[SLOT_SIDEBAR_CONTAINER] = f64::from(region & REGION_SIDEBAR != 0);
    out[SLOT_CONTENT_CONTAINER] = f64::from(region & REGION_CONTENT != 0 || focused);
}

const LEFT: usize = 0;
const RIGHT: usize = 1;
const UP: usize = 2;
const DOWN: usize = 3;

/// Canonical mean: values sorted before summation so pool order never changes a bit.
fn canonical_mean(values: &mut [f64]) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    values.sort_by(f64::total_cmp);
    let sum = values.iter().fold(0.0f64, |acc, value| acc + value);
    Some(sum / values.len() as f64)
}

/// Slots 5..15: left/right/up/down counts and area ratios, then left/right/vertical distances.
fn neighborhood_slots(candidate: &CandidateIR, pool: &[CandidateIR], out: &mut [f64]) {
    let (cx, cy) = candidate.center();
    let self_area = candidate.area();
    let mut counts = [0usize; 4];
    let mut area_ratios: [Vec<f64>; 4] = [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
    let mut directional_distances: [Vec<f64>; 4] =
        [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
    let mut all_distances: Vec<f64> = Vec::new();
    pool.iter()
        .filter(|other| candidate.is_neighbor_of(other))
        .for_each(|other| {
            let (ox, oy) = other.center();
            let dx = ox - cx;
            let dy = oy - cy;
            let direction = if dx.abs() >= dy.abs() { if dx < 0.0 { LEFT } else { RIGHT } }
            else if dy < 0.0 { UP } else { DOWN };
            let distance = (dx * dx + dy * dy).sqrt();
            counts[direction] += 1;
            area_ratios[direction].push(other.area() / self_area);
            directional_distances[direction].push(distance);
            all_distances.push(distance);
        });

    (0..4).for_each(|direction| {
        out[direction] = counts[direction].min(8) as f64 / 8.0;
        let ratio = canonical_mean(&mut area_ratios[direction])
            .map(|mean| mean.clamp(0.0, 2.0) / 2.0)
            .unwrap_or(0.0);
        out[4 + direction] = ratio;
    });

    let mut left = directional_distances[LEFT].clone();
    let mut right = directional_distances[RIGHT].clone();
    let mut vertical = directional_distances[UP].clone();
    vertical.extend(directional_distances[DOWN].iter().copied());
    let normalized = |mean: Option<f64>| {
        mean.map(|value| (value / CONTAINER_DIAGONAL).clamp(0.0, 1.0))
            .unwrap_or(0.0)
    };
    out[SLOT_LEFT_DISTANCE - SLOT_LEFT_COUNT] = normalized(canonical_mean(&mut left));
    out[SLOT_RIGHT_DISTANCE - SLOT_LEFT_COUNT] = normalized(canonical_mean(&mut right));
    out[SLOT_VERTICAL_DISTANCE - SLOT_LEFT_COUNT] = normalized(canonical_mean(&mut vertical));
}

#[cfg(test)]
mod tests {
    use super::{
        CandidateIR, GoalCond, IrError, CONTAINER_DIAGONAL, NEIGHBORHOOD_DIM,
        ROLE_BIT_FOCUSED_ACTIVE, SLOT_SCHEMA_COVERAGE, SLOT_LEFT_COUNT, SLOT_RIGHT_COUNT,
        SLOT_UP_COUNT, SLOT_DOWN_COUNT, SLOT_LEFT_AREA_RATIO, SLOT_RIGHT_AREA_RATIO,
        SLOT_UP_AREA_RATIO, SLOT_DOWN_AREA_RATIO, SLOT_LEFT_DISTANCE, SLOT_RIGHT_DISTANCE,
        SLOT_VERTICAL_DISTANCE,
    };

    fn cand(
        id: &str,
        container: &str,
        ops: &[&str],
        role_bits: u64,
        norm_box: [f64; 4],
        attrs: &[(f64, bool)],
    ) -> CandidateIR {
        let attr_vec = attrs.iter().map(|(value, _)| *value).collect();
        let missing_mask = attrs.iter().map(|(_, missing)| *missing).collect();
        CandidateIR::new(
            id,
            role_bits,
            attr_vec,
            missing_mask,
            norm_box,
            container,
            ops.iter().map(|op| (*op).to_string()).collect(),
        )
        .expect("fixture candidate must be valid")
    }

    fn goal(schema_role_bits: u64) -> GoalCond {
        GoalCond::new([0.0; NEIGHBORHOOD_DIM], schema_role_bits).expect("fixture goal must be valid")
    }

    fn bits(slots: [f64; NEIGHBORHOOD_DIM]) -> [u64; NEIGHBORHOOD_DIM] {
        slots.map(f64::to_bits)
    }

    struct Lcg(u64);

    impl Lcg {
        fn next(&mut self) -> u64 {
            self.0 = self
                .0
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            self.0
        }

        fn below(&mut self, bound: usize) -> usize {
            ((self.next() >> 33) as usize) % bound
        }
    }

    fn shuffle(pool: &mut [CandidateIR], rng: &mut Lcg) {
        (1..pool.len()).rev().for_each(|index| {
            let swap = rng.below(index + 1);
            pool.swap(index, swap);
        });
    }

    #[test]
    fn slot_layout_stays_sixteen_and_normalized() {
        let pool = vec![
            cand("c0", "ct", &["click", "type"], 0b0001, [0.40, 0.40, 0.10, 0.10], &[(0.5, false)]),
            cand("c1", "ct", &["click"], 0b0010, [0.70, 0.45, 0.05, 0.20], &[(0.1, false)]),
        ];
        let slots = pool[0]
            .neighborhood(&pool, &goal(0b0011))
            .expect("valid pool encodes");
        assert_eq!(NEIGHBORHOOD_DIM, 16);
        assert_eq!(slots.len(), 16);
        slots.iter().for_each(|slot| {
            assert!(slot.is_finite(), "slot must be finite: {slot}");
            assert!(
                (0.0..=1.0).contains(slot),
                "slot must stay normalized in [0, 1]: {slot}"
            );
        });
    }

    #[test]
    fn semantic_slots_encode_schema_then_container_region_and_focus() {
        let modal = cand("c0", "modal", &["click"], 0b0001, [0.2, 0.2, 0.1, 0.1], &[]);
        let slots = modal
            .neighborhood(std::slice::from_ref(&modal), &goal(0b0011))
            .expect("modal encodes");
        assert!((slots[SLOT_SCHEMA_COVERAGE] - 0.5).abs() < 1e-12, "slot 0 {}", slots[0]);
        assert_eq!(
            [slots[1], slots[2], slots[3], slots[4]],
            [1.0, 0.0, 0.0, 0.0],
            "modal region only"
        );

        let header = cand("c1", "header", &["click"], 0, [0.2, 0.1, 0.1, 0.1], &[]);
        let header_slots = header
            .neighborhood(std::slice::from_ref(&header), &goal(0))
            .expect("header encodes");
        assert_eq!(header_slots[SLOT_SCHEMA_COVERAGE], 0.0, "empty schema stays 0.0");
        assert_eq!(&header_slots[1..5], &[0.0, 1.0, 0.0, 0.0], "titlebar region");
        let sidebar = cand("c2", "sidebar", &["click"], 0, [0.0, 0.2, 0.2, 0.6], &[]);
        let sidebar_slots = sidebar
            .neighborhood(std::slice::from_ref(&sidebar), &goal(0))
            .expect("sidebar encodes");
        assert_eq!(&sidebar_slots[1..5], &[0.0, 0.0, 1.0, 0.0], "sidebar region");
        let content = cand("c3", "form", &["click"], 0, [0.3, 0.3, 0.2, 0.2], &[]);
        let content_slots = content
            .neighborhood(std::slice::from_ref(&content), &goal(0))
            .expect("content encodes");
        assert_eq!(&content_slots[1..5], &[0.0, 0.0, 0.0, 1.0], "content region");
        let unknown = cand("c4", "ct_unmapped", &["click"], 0, [0.3, 0.3, 0.2, 0.2], &[]);
        let focused = cand(
            "c5",
            "ct_unmapped",
            &["click"],
            1 << ROLE_BIT_FOCUSED_ACTIVE,
            [0.3, 0.3, 0.2, 0.2],
            &[],
        );
        let plain = unknown
            .neighborhood(std::slice::from_ref(&unknown), &goal(0))
            .expect("unmapped container encodes");
        let active = focused
            .neighborhood(std::slice::from_ref(&focused), &goal(0))
            .expect("focused encodes");
        assert_eq!(&plain[1..5], &[0.0, 0.0, 0.0, 0.0], "unknown container fails closed");
        assert_eq!(
            &active[1..5],
            &[0.0, 0.0, 0.0, 1.0],
            "focused/active reference bit lands in slot 4"
        );
    }

    #[test]
    fn direction_counts_cap_at_eight_and_conserve_total() {
        let self_c = cand("c0", "ct", &["click"], 0, [0.45, 0.45, 0.10, 0.10], &[]);
        let rivals: Vec<CandidateIR> = (0..12)
            .map(|index| {
                cand(
                    &format!("r{index}"),
                    "ct",
                    &["click"],
                    0,
                    [0.70 + 0.01 * index as f64, 0.46, 0.02, 0.02],
                    &[],
                )
            })
            .collect();
        let mut pool = vec![self_c.clone()];
        pool.extend(rivals);
        let capped = self_c
            .neighborhood(&pool, &goal(0))
            .expect("12 rivals encode");
        assert_eq!(capped[SLOT_RIGHT_COUNT], 1.0, "right min(12, 8) / 8 saturates");
        assert_eq!(capped[SLOT_LEFT_COUNT], 0.0);
        assert_eq!(capped[SLOT_UP_COUNT], 0.0);
        assert_eq!(capped[SLOT_DOWN_COUNT], 0.0);

        let spread = vec![
            self_c.clone(),
            cand("right", "ct", &["click"], 0, [0.70, 0.46, 0.02, 0.02], &[]),
            cand("right2", "ct", &["click"], 0, [0.72, 0.46, 0.02, 0.02], &[]),
            cand("left", "ct", &["click"], 0, [0.20, 0.46, 0.02, 0.02], &[]),
            cand("left2", "ct", &["click"], 0, [0.22, 0.46, 0.02, 0.02], &[]),
            cand("below", "ct", &["click"], 0, [0.46, 0.70, 0.02, 0.02], &[]),
            cand("above", "ct", &["click"], 0, [0.46, 0.20, 0.02, 0.02], &[]),
        ];
        let uncapped = self_c.neighborhood(&spread, &goal(0)).expect("6 rivals encode");
        let total = uncapped[SLOT_LEFT_COUNT] + uncapped[SLOT_RIGHT_COUNT] + uncapped[SLOT_UP_COUNT] + uncapped[SLOT_DOWN_COUNT];
        assert_eq!(uncapped[SLOT_LEFT_COUNT], 0.25);
        assert_eq!(uncapped[SLOT_RIGHT_COUNT], 0.25);
        assert_eq!(uncapped[SLOT_UP_COUNT], 0.125);
        assert_eq!(uncapped[SLOT_DOWN_COUNT], 0.125);
        assert!((total - 6.0 / 8.0).abs() < 1e-12, "direction total {total}");
    }

    #[test]
    fn area_ratio_mean_is_clipped_to_two_then_halved() {
        let self_c = cand("c0", "ct", &["click"], 0, [0.40, 0.40, 0.10, 0.10], &[]);
        let large = cand("c1", "ct", &["click"], 0, [0.80, 0.40, 0.15, 0.30], &[]);
        let large_slots = self_c
            .neighborhood(&[self_c.clone(), large], &goal(0))
            .expect("large neighbor encodes");
        assert_eq!(large_slots[SLOT_RIGHT_AREA_RATIO], 1.0, "ratio 4.5 clipped to 2 then halved");

        let tiny = cand("c2", "ct", &["click"], 0, [0.70, 0.45, 0.02, 0.05], &[]);
        let tiny_slots = self_c
            .neighborhood(&[self_c.clone(), tiny], &goal(0))
            .expect("tiny neighbor encodes");
        assert!(
            (tiny_slots[SLOT_RIGHT_AREA_RATIO] - 0.05).abs() < 1e-12,
            "ratio 0.1 halved = 0.05, got {}",
            tiny_slots[SLOT_RIGHT_AREA_RATIO]
        );
    }

    #[test]
    fn distance_slots_normalize_by_container_diagonal_and_clip() {
        let diag = CONTAINER_DIAGONAL;
        assert!((diag - std::f64::consts::SQRT_2).abs() < 1e-15);

        let self_c = cand("c0", "ct", &["click"], 0, [0.45, 0.45, 0.10, 0.10], &[]);
        let near = cand("near", "ct", &["click"], 0, [0.70, 0.45, 0.10, 0.10], &[]);
        let far = cand("far", "ct", &["click"], 0, [0.90, 0.45, 0.10, 0.10], &[]);
        let near_slots = self_c
            .neighborhood(&[self_c.clone(), near], &goal(0))
            .expect("near neighbor encodes");
        assert_eq!(near_slots[SLOT_LEFT_DISTANCE], 0.0);
        assert!((near_slots[SLOT_RIGHT_DISTANCE] - 0.25 / diag).abs() < 1e-15, "right distance {}", near_slots[SLOT_RIGHT_DISTANCE]);
        assert_eq!(near_slots[SLOT_VERTICAL_DISTANCE], 0.0);

        let far_slots = self_c
            .neighborhood(&[self_c.clone(), far], &goal(0))
            .expect("far neighbor encodes");
        assert!((far_slots[SLOT_RIGHT_DISTANCE] - 0.45 / diag).abs() < 1e-15);
        assert!(
            (far_slots[SLOT_RIGHT_DISTANCE] / near_slots[SLOT_RIGHT_DISTANCE] - 1.8).abs() < 1e-12,
            "normalized offsets must scale proportionally, never clip at a pixel constant"
        );

        let left = cand("left", "ct", &["click"], 0, [0.35, 0.45, 0.10, 0.10], &[]);
        let up = cand("up", "ct", &["click"], 0, [0.45, 0.25, 0.10, 0.10], &[]);
        let down = cand("down", "ct", &["click"], 0, [0.45, 0.85, 0.10, 0.10], &[]);
        let mixed = self_c.neighborhood(&[left, up, down], &goal(0)).expect("mixed distances");
        assert!((mixed[SLOT_LEFT_DISTANCE] - 0.10 / diag).abs() < 1e-15);
        assert_eq!(mixed[SLOT_RIGHT_DISTANCE], 0.0);
        assert!((mixed[SLOT_VERTICAL_DISTANCE] - 0.30 / diag).abs() < 1e-15);

        let corner = cand("corner", "ct", &["click"], 0, [0.95, 0.95, 0.05, 0.05], &[]);
        let corner_slots = self_c
            .neighborhood(&[self_c.clone(), corner], &goal(0))
            .expect("corner neighbor encodes");
        assert!(
            (corner_slots[SLOT_RIGHT_DISTANCE] - 0.475).abs() < 1e-15,
            "diagonal tie uses the right bucket: {}",
            corner_slots[SLOT_RIGHT_DISTANCE]
        );
        assert!(corner_slots[SLOT_LEFT_DISTANCE] <= 1.0 && corner_slots[SLOT_RIGHT_DISTANCE] <= 1.0 && corner_slots[SLOT_VERTICAL_DISTANCE] <= 1.0);
    }

    #[test]
    fn only_same_container_shared_legal_op_candidates_are_neighbors() {
        let self_c = cand("c0", "ct-a", &["click", "type"], 0, [0.45, 0.45, 0.10, 0.10], &[]);
        let shared = cand("c1", "ct-a", &["type"], 0, [0.70, 0.46, 0.02, 0.02], &[]);
        let disjoint = cand("c2", "ct-a", &["paste"], 0, [0.20, 0.46, 0.02, 0.02], &[]);
        let other_container = cand("c3", "ct-b", &["click"], 0, [0.46, 0.70, 0.02, 0.02], &[]);
        let duplicate_id = cand("c0", "ct-a", &["click"], 0, [0.46, 0.20, 0.02, 0.02], &[]);
        let pool = vec![self_c.clone(), shared, disjoint, other_container, duplicate_id];
        let slots = self_c.neighborhood(&pool, &goal(0)).expect("mixed pool encodes");
        let total = slots[SLOT_LEFT_COUNT] + slots[SLOT_RIGHT_COUNT] + slots[SLOT_UP_COUNT] + slots[SLOT_DOWN_COUNT];
        assert!((total - 0.125).abs() < 1e-12, "only one shared-op neighbor counts: {total}");
        assert_eq!(slots[SLOT_RIGHT_COUNT], 0.125);

        let isolated = self_c.neighborhood(std::slice::from_ref(&self_c), &goal(0)).expect("self only");
        assert_eq!(isolated[SLOT_LEFT_COUNT], 0.0);
        assert_eq!(isolated[SLOT_LEFT_AREA_RATIO], 0.0);
    }

    #[test]
    fn empty_direction_reports_zero_count_and_zero_mean() {
        let self_c = cand("c0", "ct", &["click"], 0, [0.45, 0.45, 0.10, 0.10], &[]);
        let left = cand("c1", "ct", &["click"], 0, [0.20, 0.46, 0.02, 0.02], &[]);
        let slots = self_c
            .neighborhood(&[self_c.clone(), left], &goal(0))
            .expect("left-only encodes");
        assert_eq!(slots[SLOT_LEFT_COUNT], 0.125, "left count");
        assert!(
            (slots[SLOT_LEFT_AREA_RATIO] - 0.02).abs() < 1e-12,
            "left area ratio 0.04 halved = 0.02, got {}",
            slots[SLOT_LEFT_AREA_RATIO]
        );
        assert_eq!(slots[SLOT_RIGHT_COUNT], 0.0);
        assert_eq!(slots[SLOT_UP_COUNT], 0.0);
        assert_eq!(slots[SLOT_DOWN_COUNT], 0.0);
        assert_eq!(slots[SLOT_RIGHT_AREA_RATIO], 0.0, "empty right direction keeps 0.0 rather than invented 1.0");
        assert_eq!(slots[SLOT_UP_AREA_RATIO], 0.0);
        assert_eq!(slots[SLOT_DOWN_AREA_RATIO], 0.0);
    }

    #[test]
    fn permutation_invariance_is_bitwise_over_one_hundred_shuffles() {
        let base: Vec<CandidateIR> = (0..24)
            .map(|index| {
                let ops: &[&str] = if index % 2 == 0 { &["click"] } else { &["click", "type"] };
                cand(
                    &format!("c{index}"),
                    "ct",
                    ops,
                    1 << (index % 5),
                    [
                        0.02 + 0.035 * index as f64,
                        0.04 + 0.02 * ((index * 7) % 24) as f64,
                        0.03,
                        0.02 + 0.001 * (index % 4) as f64,
                    ],
                    &[(index as f64, false)],
                )
            })
            .collect();
        let target = "c7";
        let goal_a = goal(0b1011);
        let reference = bits(
            base.iter()
                .find(|candidate| candidate.cand_id == target)
                .expect("target present")
                .neighborhood(&base, &goal_a)
                .expect("reference encodes"),
        );
        let mut rng = Lcg(0x5eed_1234_abcd_0001);
        (0..100).for_each(|_| {
            let mut pool = base.clone();
            shuffle(&mut pool, &mut rng);
            let candidate = pool
                .iter()
                .find(|item| item.cand_id == target)
                .expect("target survives shuffle");
            assert_eq!(
                bits(candidate.neighborhood(&pool, &goal_a).expect("shuffled encodes")),
                reference,
                "permutation must not change a single bit"
            );
        });
    }

    #[test]
    fn goal_vec_does_not_leak_into_neighborhood_while_schema_bits_do() {
        let pool = vec![
            cand("c0", "ct", &["click"], 0b0001, [0.40, 0.40, 0.10, 0.10], &[]),
            cand("c1", "ct", &["click"], 0b0010, [0.70, 0.45, 0.10, 0.10], &[]),
        ];
        let flat = GoalCond::new([0.0; NEIGHBORHOOD_DIM], 0b0011).expect("flat goal");
        let saturated = GoalCond::new([1.0; NEIGHBORHOOD_DIM], 0b0011).expect("saturated goal");
        let a = pool[0].neighborhood(&pool, &flat).expect("flat encodes");
        let b = pool[0].neighborhood(&pool, &saturated).expect("saturated encodes");
        assert_eq!(bits(a), bits(b), "goal_vec must reach the trunk via FiLM, not the candidate vector");

        let flipped = GoalCond::new([0.0; NEIGHBORHOOD_DIM], 0b0100).expect("flipped goal");
        let c = pool[0].neighborhood(&pool, &flipped).expect("flipped encodes");
        assert_ne!(bits(c)[..1], bits(a)[..1], "schema role bits shape slot 0");
        assert_eq!(bits(c)[5..], bits(a)[5..], "geometry slots stay goal independent");
    }

    #[test]
    fn missing_mask_is_explicit_and_never_filled_with_false() {
        let mismatch = CandidateIR::new(
            "c0",
            0,
            vec![1.0, 2.0],
            vec![false],
            [0.10, 0.10, 0.10, 0.10],
            "ct",
            vec!["click".to_string()],
        );
        assert!(matches!(
            mismatch,
            Err(IrError::AttrMaskLenMismatch { attr_len: 2, mask_len: 1 })
        ));

        let nan_unmasked = CandidateIR::new(
            "c0",
            0,
            vec![f64::NAN],
            vec![false],
            [0.10, 0.10, 0.10, 0.10],
            "ct",
            vec!["click".to_string()],
        );
        assert!(matches!(nan_unmasked, Err(IrError::NonFiniteAttr { index: 0 })));

        let masked = cand(
            "c0",
            "ct",
            &["click"],
            0,
            [0.10, 0.10, 0.20, 0.20],
            &[(1.0, false), (f64::NAN, true)],
        );
        assert_eq!(masked.attr_value(0), Some(1.0));
        assert_eq!(masked.attr_value(1), None, "missing attribute must stay absent, never false/0.0");
        assert_eq!(masked.attr_value(2), None, "out-of-range index is absent, not fabricated");

        let present_twin = cand(
            "c0",
            "ct",
            &["click"],
            0,
            [0.10, 0.10, 0.20, 0.20],
            &[(1.0, false), (0.0, false)],
        );
        assert_eq!(present_twin.attr_value(1), Some(0.0));
        let absent_slots = masked.neighborhood(std::slice::from_ref(&masked), &goal(0)).expect("masked encodes");
        let present_slots = present_twin
            .neighborhood(std::slice::from_ref(&present_twin), &goal(0))
            .expect("present encodes");
        assert_eq!(
            bits(absent_slots),
            bits(present_slots),
            "geometry slots must not depend on a fabricated attribute value"
        );
    }

    #[test]
    fn box_must_be_finite_and_inside_container_with_positive_area() {
        let out_of_container = CandidateIR::new(
            "c0",
            0,
            vec![],
            vec![],
            [0.0, 0.0, 1.2, 0.1],
            "ct",
            vec!["click".to_string()],
        );
        assert!(matches!(
            out_of_container,
            Err(IrError::BoxOutOfContainerRange { axis: 2 })
        ));

        let non_finite = CandidateIR::new(
            "c0",
            0,
            vec![],
            vec![],
            [f64::NAN, 0.0, 0.1, 0.1],
            "ct",
            vec!["click".to_string()],
        );
        assert!(matches!(non_finite, Err(IrError::NonFiniteBox { axis: 0 })));

        let degenerate = CandidateIR::new(
            "c0",
            0,
            vec![],
            vec![],
            [0.1, 0.1, 0.0, 0.2],
            "ct",
            vec!["click".to_string()],
        );
        assert!(matches!(degenerate, Err(IrError::DegenerateBox { axis: 2 })));
    }

    #[test]
    fn goal_must_be_finite() {
        let nan_goal = GoalCond::new([f64::NAN; NEIGHBORHOOD_DIM], 0);
        assert!(matches!(nan_goal, Err(IrError::NonFiniteGoal { index: 0 })));
    }

    #[test]
    fn invalid_pool_member_is_rejected_with_its_index() {
        let self_c = cand("c0", "ct", &["click"], 0, [0.40, 0.40, 0.10, 0.10], &[]);
        let broken = CandidateIR {
            cand_id: "c1".to_string(),
            role_bits: 0,
            attr_vec: vec![1.0],
            missing_mask: vec![],
            norm_box: [0.70, 0.45, 0.10, 0.10],
            container_id: "ct".to_string(),
            legal_ops: vec!["click".to_string()],
        };
        let failure = self_c.neighborhood(&[self_c.clone(), broken], &goal(0));
        assert!(matches!(
            failure,
            Err(IrError::InvalidPoolMember { index: 1, .. })
        ));
    }

    #[test]
    fn neighborhood_is_deterministic_across_repeated_calls() {
        let pool = vec![
            cand("c0", "ct", &["click"], 0b0001, [0.10, 0.10, 0.20, 0.20], &[(3.0, false)]),
            cand("c1", "ct", &["click"], 0b0010, [0.60, 0.15, 0.10, 0.40], &[(9.0, true)]),
        ];
        let first = pool[0].neighborhood(&pool, &goal(0b0011)).expect("first call");
        let second = pool[0].neighborhood(&pool, &goal(0b0011)).expect("second call");
        assert_eq!(bits(first), bits(second));
    }
}
