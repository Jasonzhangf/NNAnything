use std::collections::HashSet;
use crate::json::{escape_json_str, JsonVal};

fn bool_val(v: Option<bool>) -> f64 {
    if v == Some(true) { 1.0 } else { 0.0 }
}

fn is_unmeasured<T>(v: &Option<T>) -> f64 {
    if v.is_none() { 1.0 } else { 0.0 }
}

fn clamp_unit(v: Option<f64>) -> f64 {
    match v {
        Some(n) if n.is_finite() => n.clamp(0.0, 1.0),
        _ => 0.0,
    }
}

fn softmax_top<'a, F: Fn(&[f64; 64]) -> f64>(
    options: &[&'a str],
    vectors: &[[f64; 64]],
    forward: &F,
) -> Vec<(&'a str, f64, f64)> {
    let scores: Vec<f64> = vectors.iter().map(forward).collect();
    let max_s = scores.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
    let exps: Vec<f64> = scores.iter().map(|s| (s - max_s).exp()).collect();
    let sum: f64 = exps.iter().sum();
    let mut ranked: Vec<(&str, f64, f64)> = options
        .iter()
        .enumerate()
        .map(|(i, &opt)| (opt, exps[i] / sum, scores[i]))
        .collect();
    ranked.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    ranked
}

// ---------------------------------------------------------------------------
// Stage 1 Encoders
// ---------------------------------------------------------------------------

fn encode_result_link(c: &JsonVal) -> [f64; 64] {
    let mut x = [0.0f64; 64];
    let fv = c.field_bool("foregroundVisible");
    let iv = c.field_bool("intersectsViewport");
    let im = c.field_bool("inMainOrContentRegion");
    let inv = c.field_bool("inNavOrHeaderOrFooter");
    let irl = c.field_bool("inRepeatedListItem");
    let hq = c.field_bool("hasQueryTokenMatch");
    let tl = c.field_i64("textLenBand");
    let ha = c.field_bool("hasAdjacentSnippetText");
    let ip = c.field_bool("isPaginationOrControlLink");
    let ie = c.field_bool("isExternalOrAdLike");
    let db = c.field_str("depthBand");
    let ma = c.field_bool("multiAnchorPageChanged");
    let nn = c.field_bool("noNewObstacleOverlay");

    x[0] = bool_val(fv);
    x[1] = bool_val(ma);
    x[2] = bool_val(nn);
    x[3] = bool_val(iv);
    x[4] = bool_val(im);
    x[5] = bool_val(inv);
    x[6] = bool_val(irl);
    x[7] = bool_val(hq);
    x[8] = if tl == Some(0) { 1.0 } else { 0.0 };
    x[9] = if tl == Some(1) { 1.0 } else { 0.0 };
    x[10] = if tl == Some(2) { 1.0 } else { 0.0 };
    x[11] = bool_val(ha);
    x[12] = bool_val(ip);
    x[13] = bool_val(ie);
    x[14] = if db == Some("shallow") { 1.0 } else { 0.0 };
    x[15] = if db == Some("middle") { 1.0 } else { 0.0 };
    x[16] = if db == Some("deep") { 1.0 } else { 0.0 };

    x[17] = is_unmeasured(&fv);
    x[18] = is_unmeasured(&iv);
    x[19] = is_unmeasured(&im);
    x[20] = is_unmeasured(&inv);
    x[21] = is_unmeasured(&irl);
    x[22] = is_unmeasured(&hq);
    x[23] = is_unmeasured(&tl);
    x[24] = is_unmeasured(&ha);
    x[25] = is_unmeasured(&ip);
    x[26] = is_unmeasured(&ie);
    x[27] = is_unmeasured(&db);
    x[28] = is_unmeasured(&ma);
    x[29] = is_unmeasured(&nn);

    x[56] = 1.0;
    x[57] = 1.0;
    x
}

fn encode_pagination(c: &JsonVal) -> [f64; 64] {
    let mut x = [0.0f64; 64];
    let fv = c.field_bool("foregroundVisible");
    let ib = c.field_bool("isButtonOrLink");
    let ipc = c.field_bool("inPaginationContainer");
    let inh = c.field_bool("inNavOrHeader");
    let hnc = c.field_bool("hasNextCue");
    let hpc = c.field_bool("hasPrevCue");
    let inp = c.field_bool("isNumericPageLink");
    let idc = c.field_bool("isDisabledOrCurrent");
    let nb = c.field_bool("nearBottomOfResults");
    let tl = c.field_i64("textLenBand");

    x[0] = bool_val(fv);
    x[1] = bool_val(ib);
    x[2] = bool_val(ipc);
    x[3] = bool_val(inh);
    x[4] = bool_val(hnc);
    x[5] = bool_val(hpc);
    x[6] = bool_val(inp);
    x[7] = bool_val(idc);
    x[8] = bool_val(nb);
    x[9] = if tl == Some(0) { 1.0 } else { 0.0 };
    x[10] = if tl == Some(1) { 1.0 } else { 0.0 };
    x[11] = if tl == Some(2) { 1.0 } else { 0.0 };

    x[17] = is_unmeasured(&fv);
    x[18] = is_unmeasured(&ib);
    x[19] = is_unmeasured(&ipc);
    x[20] = is_unmeasured(&inh);
    x[21] = is_unmeasured(&hnc);
    x[22] = is_unmeasured(&hpc);
    x[23] = is_unmeasured(&inp);
    x[24] = is_unmeasured(&idc);
    x[25] = is_unmeasured(&nb);
    x[26] = is_unmeasured(&tl);

    x[56] = 1.0;
    x[57] = 1.0;
    x
}

fn encode_dedup(c: &JsonVal, opt_idx: usize) -> [f64; 64] {
    let mut x = [0.0f64; 64];
    x[opt_idx] = 1.0;
    let eh = c.field_bool("exactHrefMatch");
    let sp = c.field_bool("samePathIgnoringQueryAndHash");
    let st = c.field_bool("sameNormalizedTitleText");
    let sc = c.field_bool("sameParentCardOrPost");
    let ot = c.field_bool("onlyTrackingParamsDiffer");

    x[2] = bool_val(eh);
    x[3] = bool_val(sp);
    x[4] = bool_val(st);
    x[5] = bool_val(sc);
    x[6] = bool_val(ot);

    x[18] = is_unmeasured(&eh);
    x[19] = is_unmeasured(&sp);
    x[20] = is_unmeasured(&st);
    x[21] = is_unmeasured(&sc);
    x[22] = is_unmeasured(&ot);

    x[56] = 1.0;
    x[57] = 1.0;
    x
}

fn encode_page_bottom(c: &JsonVal, opt_idx: usize) -> [f64; 64] {
    let mut x = [0.0f64; 64];
    x[opt_idx] = 1.0;
    let sr = c.field_f64("scrollProgressRatio");
    let shc = c.field_bool("scrollHeightChangedAfterScroll");
    let hec = c.field_bool("hasEndOfListCue");
    let hls = c.field_bool("hasLoadingSpinner");
    let nbp = c.field_bool("nearBottomPaginationVisible");
    let nia = c.field_bool("newItemsAfterLastScroll");

    x[4] = clamp_unit(sr);
    x[5] = bool_val(shc);
    x[6] = bool_val(hec);
    x[7] = bool_val(hls);
    x[8] = bool_val(nbp);
    x[9] = bool_val(nia);

    x[18] = is_unmeasured(&sr);
    x[19] = is_unmeasured(&shc);
    x[20] = is_unmeasured(&hec);
    x[21] = is_unmeasured(&hls);
    x[22] = is_unmeasured(&nbp);
    x[23] = is_unmeasured(&nia);

    x[56] = 1.0;
    x[57] = 1.0;
    x
}

fn encode_count_satisfaction(c: &JsonVal, opt_idx: usize) -> [f64; 64] {
    let mut x = [0.0f64; 64];
    x[opt_idx] = 1.0;
    let cr = c.field_f64("collectedRatio");
    let cm = c.field_bool("countMeetsOrExceedsTarget");
    let vr = c.field_f64("validResultScoreMean");
    let bs = c.field_f64("bottomSemanticSignal");
    let nc = c.field_f64("nextControlSignal");
    let nnu = c.field_bool("noNewUniqueItems");
    let od = c.field_bool("obstacleDetected");

    x[4] = clamp_unit(cr);
    x[5] = bool_val(cm);
    x[6] = clamp_unit(vr);
    x[7] = clamp_unit(bs);
    x[8] = clamp_unit(nc);
    x[9] = bool_val(nnu);
    x[10] = bool_val(od);

    x[18] = is_unmeasured(&cr);
    x[19] = is_unmeasured(&cm);
    x[20] = is_unmeasured(&vr);
    x[21] = is_unmeasured(&bs);
    x[22] = is_unmeasured(&nc);
    x[23] = is_unmeasured(&nnu);
    x[24] = is_unmeasured(&od);

    x[56] = 1.0;
    x[57] = 1.0;
    x
}

fn encode_page_action(c: &JsonVal, opt_idx: usize) -> [f64; 64] {
    let mut x = [0.0f64; 64];
    x[opt_idx] = 1.0;
    let tr = c.field_bool("targetReached");
    let iap = c.field_i64("itemsAddedThisPageBand");
    let iae = c.field_i64("itemsAddedLastExpandBand");
    let srb = c.field_i64("scrollRatioBand");
    let bs = c.field_f64("bottomSemanticSignal");
    let nc = c.field_f64("nextControlSignal");
    let pca = c.field_bool("prevControlAvailable");
    let anp = c.field_bool("arrivedNewPage");
    let od = c.field_bool("obstacleDetected");

    x[5] = bool_val(tr);
    x[6] = if iap == Some(0) { 1.0 } else { 0.0 };
    x[7] = if iap == Some(1) { 1.0 } else { 0.0 };
    x[8] = if iap == Some(2) { 1.0 } else { 0.0 };
    x[9] = if iae == Some(1) { 1.0 } else { 0.0 };
    x[10] = if srb == Some(0) { 1.0 } else { 0.0 };
    x[11] = if srb == Some(1) { 1.0 } else { 0.0 };
    x[12] = if srb == Some(2) { 1.0 } else { 0.0 };
    x[13] = clamp_unit(bs);
    x[14] = clamp_unit(nc);
    x[15] = bool_val(pca);
    x[16] = bool_val(anp);
    x[17] = bool_val(od);

    x[18] = is_unmeasured(&tr);
    x[19] = is_unmeasured(&iap);
    x[20] = is_unmeasured(&iae);
    x[21] = is_unmeasured(&srb);
    x[22] = is_unmeasured(&bs);
    x[23] = is_unmeasured(&nc);
    x[24] = is_unmeasured(&pca);
    x[25] = is_unmeasured(&anp);
    x[26] = is_unmeasured(&od);

    x[56] = 1.0;
    x[57] = 1.0;
    x
}

// ---------------------------------------------------------------------------
// Stage 2 Encoders
// ---------------------------------------------------------------------------

fn encode_comment_block(c: &JsonVal) -> [f64; 64] {
    let mut x = [0.0f64; 64];
    let fv = c.field_bool("foregroundVisible");
    let icr = c.field_bool("inCommentRegion");
    let amc = c.field_bool("afterMainContent");
    let iril = c.field_bool("inRepeatedItemList");
    let ha = c.field_bool("hasAuthorOrAvatarSibling");
    let ht = c.field_bool("hasTimestampOrLikeSibling");
    let inr = c.field_bool("inNavOrRecommendOrAd");
    let tl = c.field_i64("textLenBand");
    let id = c.field_i64("indentDepthBand");

    x[0] = bool_val(fv);
    x[1] = bool_val(icr);
    x[2] = bool_val(amc);
    x[3] = bool_val(iril);
    x[4] = bool_val(ha);
    x[5] = bool_val(ht);
    x[6] = bool_val(inr);
    x[7] = if tl == Some(0) { 1.0 } else { 0.0 };
    x[8] = if tl == Some(1) { 1.0 } else { 0.0 };
    x[9] = if tl == Some(2) { 1.0 } else { 0.0 };
    x[10] = if id == Some(0) { 1.0 } else { 0.0 };
    x[11] = if id == Some(1) { 1.0 } else { 0.0 };
    x[12] = if id == Some(2) { 1.0 } else { 0.0 };

    x[18] = is_unmeasured(&fv);
    x[19] = is_unmeasured(&icr);
    x[20] = is_unmeasured(&amc);
    x[21] = is_unmeasured(&iril);
    x[22] = is_unmeasured(&ha);
    x[23] = is_unmeasured(&ht);
    x[24] = is_unmeasured(&inr);
    x[25] = is_unmeasured(&tl);
    x[26] = is_unmeasured(&id);

    x[56] = 1.0;
    x[57] = 1.0;
    x
}

fn encode_comment_role(c: &JsonVal, opt_idx: usize) -> [f64; 64] {
    let mut x = [0.0f64; 64];
    x[opt_idx] = 1.0;
    let nd = c.field_i64("nestingDepthBand");
    let ind = c.field_bool("indentedFromPrevious");
    let irs = c.field_bool("insideReplySubContainer");
    let hrt = c.field_bool("hasReplyToTargetCue");
    let amp = c.field_bool("authorMatchesPostAuthor");
    let heo = c.field_bool("hasExplicitOpBadge");

    x[4] = if nd == Some(0) { 1.0 } else { 0.0 };
    x[5] = if nd == Some(1) { 1.0 } else { 0.0 };
    x[6] = if nd == Some(2) { 1.0 } else { 0.0 };
    x[7] = bool_val(ind);
    x[8] = bool_val(irs);
    x[9] = bool_val(hrt);
    x[10] = bool_val(amp);
    x[11] = bool_val(heo);

    x[18] = is_unmeasured(&nd);
    x[19] = is_unmeasured(&ind);
    x[20] = is_unmeasured(&irs);
    x[21] = is_unmeasured(&hrt);
    x[22] = is_unmeasured(&amp);
    x[23] = is_unmeasured(&heo);

    x[56] = 1.0;
    x[57] = 1.0;
    x
}

fn encode_comment_control(c: &JsonVal, opt_idx: usize) -> [f64; 64] {
    let mut x = [0.0f64; 64];
    x[opt_idx] = 1.0;
    let fv = c.field_bool("foregroundVisible");
    let ie = c.field_bool("isEnabled");
    let icr = c.field_bool("insideCommentRegion");
    let ist = c.field_bool("insideSingleCommentThread");
    let her = c.field_bool("hasExpandRepliesCue");
    let hlm = c.field_bool("hasLoadMoreCommentsCue");
    let hnp = c.field_bool("hasNextPageCue");
    let inp = c.field_bool("isNumericPageLink");

    x[4] = bool_val(fv);
    x[5] = bool_val(ie);
    x[6] = bool_val(icr);
    x[7] = bool_val(ist);
    x[8] = bool_val(her);
    x[9] = bool_val(hlm);
    x[10] = bool_val(hnp);
    x[11] = bool_val(inp);

    x[18] = is_unmeasured(&fv);
    x[19] = is_unmeasured(&ie);
    x[20] = is_unmeasured(&icr);
    x[21] = is_unmeasured(&ist);
    x[22] = is_unmeasured(&her);
    x[23] = is_unmeasured(&hlm);
    x[24] = is_unmeasured(&hnp);
    x[25] = is_unmeasured(&inp);

    x[56] = 1.0;
    x[57] = 1.0;
    x
}

fn encode_comment_bottom(c: &JsonVal, opt_idx: usize) -> [f64; 64] {
    let mut x = [0.0f64; 64];
    x[opt_idx] = 1.0;
    let sr = c.field_f64("scrollProgressRatio");
    let chg = c.field_bool("commentHeightGrewAfterScroll");
    let ncs = c.field_bool("newCommentsAfterScroll");
    let hec = c.field_bool("hasEndOfCommentsCue");
    let hls = c.field_bool("hasLoadingSpinner");
    let hmn = c.field_bool("hasMoreOrNextControlVisible");

    x[4] = clamp_unit(sr);
    x[5] = bool_val(chg);
    x[6] = bool_val(ncs);
    x[7] = bool_val(hec);
    x[8] = bool_val(hls);
    x[9] = bool_val(hmn);

    x[18] = is_unmeasured(&sr);
    x[19] = is_unmeasured(&chg);
    x[20] = is_unmeasured(&ncs);
    x[21] = is_unmeasured(&hec);
    x[22] = is_unmeasured(&hls);
    x[23] = is_unmeasured(&hmn);

    x[56] = 1.0;
    x[57] = 1.0;
    x
}

fn encode_comment_action(c: &JsonVal, opt_idx: usize) -> [f64; 64] {
    let mut x = [0.0f64; 64];
    x[opt_idx] = 1.0;
    let tr = c.field_bool("targetReached");
    let erb = c.field_i64("expandableReplyCountBand");
    let hlm = c.field_bool("hasLoadMoreOrNextControl");
    let cab = c.field_i64("commentsAddedThisStepBand");
    let bs = c.field_f64("bottomSemanticSignal");
    let hec = c.field_bool("hasEndOfCommentsCue");
    let od = c.field_bool("obstacleDetected");

    x[6] = bool_val(tr);
    x[7] = if erb == Some(0) { 1.0 } else { 0.0 };
    x[8] = if erb == Some(1) { 1.0 } else { 0.0 };
    x[9] = if erb == Some(2) { 1.0 } else { 0.0 };
    x[10] = bool_val(hlm);
    x[11] = if cab == Some(0) { 1.0 } else { 0.0 };
    x[12] = if cab == Some(1) { 1.0 } else { 0.0 };
    x[13] = if cab == Some(2) { 1.0 } else { 0.0 };
    x[14] = clamp_unit(bs);
    x[15] = bool_val(hec);
    x[16] = bool_val(od);

    x[20] = is_unmeasured(&tr);
    x[21] = is_unmeasured(&erb);
    x[22] = is_unmeasured(&hlm);
    x[23] = is_unmeasured(&cab);
    x[24] = is_unmeasured(&bs);
    x[25] = is_unmeasured(&hec);
    x[26] = is_unmeasured(&od);

    x[56] = 1.0;
    x[57] = 1.0;
    x
}

fn encode_detail_content_block(c: &JsonVal, opt_idx: usize) -> [f64; 64] {
    let mut x = [0.0f64; 64];
    x[opt_idx] = 1.0;
    let fv = c.field_bool("foregroundVisible");
    let im = c.field_bool("inMainContentRegion");
    let inh = c.field_bool("inNavOrHeaderOrChrome");
    let icr = c.field_bool("inCommentOrRecommend");
    let iht = c.field_bool("isHeadingOrTitleTag");
    let ial = c.field_bool("isAuthorLinkOrNameNode");
    let ipa = c.field_bool("isParagraphOrArticleText");
    let bcr = c.field_bool("beforeCommentRegion");
    let tl = c.field_i64("textLenBand");
    let hcc = c.field_bool("hasChromeControlWords");

    x[4] = bool_val(fv);
    x[5] = bool_val(im);
    x[6] = bool_val(inh);
    x[7] = bool_val(icr);
    x[8] = bool_val(iht);
    x[9] = bool_val(ial);
    x[10] = bool_val(ipa);
    x[11] = bool_val(bcr);
    x[12] = if tl == Some(0) { 1.0 } else { 0.0 };
    x[13] = if tl == Some(1) { 1.0 } else { 0.0 };
    x[14] = if tl == Some(2) { 1.0 } else { 0.0 };
    x[15] = bool_val(hcc);

    x[18] = is_unmeasured(&fv);
    x[19] = is_unmeasured(&im);
    x[20] = is_unmeasured(&inh);
    x[21] = is_unmeasured(&icr);
    x[22] = is_unmeasured(&iht);
    x[23] = is_unmeasured(&ial);
    x[24] = is_unmeasured(&ipa);
    x[25] = is_unmeasured(&bcr);
    x[26] = is_unmeasured(&tl);
    x[27] = is_unmeasured(&hcc);

    x[56] = 1.0;
    x[57] = 1.0;
    x
}

fn encode_auth_control(c: &JsonVal, opt_idx: usize) -> [f64; 64] {
    let mut x = [0.0f64; 64];
    x[opt_idx] = 1.0;
    let fv = c.field_bool("foregroundVisible");
    let ii = c.field_bool("isInputElement");
    let ip = c.field_bool("isPasswordType");
    let ib = c.field_bool("isButtonOrSubmit");
    let id = c.field_bool("insideDialogOrModal");
    let ha = c.field_bool("hasAccountOrEmailOrPhoneCue");
    let hp = c.field_bool("hasPasswordCue");
    let hv = c.field_bool("hasVerifyCodeCue");
    let hs = c.field_bool("hasSendCodeCue");
    let hl = c.field_bool("hasLoginOrRegisterCue");
    let hc = c.field_bool("hasCheckinCue");
    let hd = c.field_bool("hasDismissCue");

    x[8] = bool_val(fv);
    x[9] = bool_val(ii);
    x[10] = bool_val(ip);
    x[11] = bool_val(ib);
    x[12] = bool_val(id);
    x[13] = bool_val(ha);
    x[14] = bool_val(hp);
    x[15] = bool_val(hv);
    x[16] = bool_val(hs);
    x[17] = bool_val(hl);
    x[18] = bool_val(hc);
    x[19] = bool_val(hd);

    x[24] = is_unmeasured(&fv);
    x[25] = is_unmeasured(&ii);
    x[26] = is_unmeasured(&ip);
    x[27] = is_unmeasured(&ib);
    x[28] = is_unmeasured(&id);
    x[29] = is_unmeasured(&ha);
    x[30] = is_unmeasured(&hp);
    x[31] = is_unmeasured(&hv);
    x[32] = is_unmeasured(&hs);
    x[33] = is_unmeasured(&hl);
    x[34] = is_unmeasured(&hc);
    x[35] = is_unmeasured(&hd);

    x[56] = 1.0;
    x[57] = 1.0;
    x
}

fn encode_auth_action(c: &JsonVal, opt_idx: usize) -> [f64; 64] {
    let mut x = [0.0f64; 64];
    x[opt_idx] = 1.0;
    let hc = c.field_bool("hasActiveChallengeOrQr");
    let hm = c.field_bool("hasAnnouncementModal");
    let od = c.field_bool("onAuthenticatedDashboard");
    let ct = c.field_bool("claimedToday");
    let hcc = c.field_bool("hasCheckinControl");
    let haf = c.field_bool("hasAuthFormControls");

    x[6] = bool_val(hc);
    x[7] = bool_val(hm);
    x[8] = bool_val(od);
    x[9] = bool_val(ct);
    x[10] = bool_val(hcc);
    x[11] = bool_val(haf);

    x[18] = is_unmeasured(&hc);
    x[19] = is_unmeasured(&hm);
    x[20] = is_unmeasured(&od);
    x[21] = is_unmeasured(&ct);
    x[22] = is_unmeasured(&hcc);
    x[23] = is_unmeasured(&haf);

    x[56] = 1.0;
    x[57] = 1.0;
    x
}

fn encode_ticket_control(c: &JsonVal, opt_idx: usize) -> [f64; 64] {
    let mut x = [0.0f64; 64];
    x[opt_idx] = 1.0;
    let fields = [
        "foregroundVisible",
        "isEnabled",
        "isInputOrSelect",
        "isCheckbox",
        "isSelectElement",
        "isButtonOrLink",
        "insideDialogOrModal",
        "hasFromStationCue",
        "hasToStationCue",
        "hasDateCue",
        "hasTrainTypeCue",
        "hasQueryCue",
        "hasBookCue",
        "hasPassengerCue",
        "hasSeatTypeCue",
        "hasSubmitOrderCue",
        "hasDismissCue",
    ];
    for (i, key) in fields.iter().enumerate() {
        let v = c.field_bool(key);
        x[12 + i] = bool_val(v);
        x[30 + i] = is_unmeasured(&v);
    }
    x[56] = 1.0;
    x[57] = 1.0;
    x
}

fn encode_ticket_action(c: &JsonVal, opt_idx: usize) -> [f64; 64] {
    let mut x = [0.0f64; 64];
    x[opt_idx] = 1.0;
    let fields = [
        "hasBlockingModal",
        "hasQueryFormControls",
        "queryExecutedForTarget",
        "previousAnchorStillValid",
        "targetRowBookEnabled",
        "targetRowBookDisabled",
        "onConfirmPassengerPage",
        "passengerAndSeatPrefilled",
        "hasSubmitOrderButton",
        "hasPaymentOrHumanGate",
    ];
    for (i, key) in fields.iter().enumerate() {
        let v = c.field_bool(key);
        x[8 + i] = bool_val(v);
        x[24 + i] = is_unmeasured(&v);
    }
    x[56] = 1.0;
    x[57] = 1.0;
    x
}

// ---------------------------------------------------------------------------
// Adaptive Dispatch by Model Encoder Version
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// CLI Encoder: nnanything.cli.command-policy.encoder.v1
// ---------------------------------------------------------------------------

const CLI_STAGE0_HEADS: [&str; 10] = [
    "unsupported",
    "DEFER",
    "NOOP",
    "pwd",
    "cd",
    "ls",
    "path.resolve",
    "path.relative",
    "path.parts",
    "entry.inspect",
];

fn stage0_head_index(head: &str) -> Option<usize> {
    CLI_STAGE0_HEADS.iter().position(|&h| h == head)
}

fn native_search_tool_code(tool: &str) -> Option<usize> {
    match tool {
        "none" => Some(0),
        "find" => Some(1),
        "rg" => Some(2),
        "grep" => Some(3),
        _ => None,
    }
}

fn nullable_str_field<'a>(obj: &'a JsonVal, key: &str) -> Result<Option<&'a str>, &'static str> {
    match obj.field(key) {
        Some(JsonVal::Null) => Ok(None),
        Some(JsonVal::Str(s)) => Ok(Some(s.as_str())),
        _ => Err("invalid_nullable_string_field"),
    }
}

fn nullable_bool_field(obj: &JsonVal, key: &str) -> Result<Option<bool>, &'static str> {
    match obj.field(key) {
        Some(JsonVal::Null) => Ok(None),
        Some(JsonVal::Bool(b)) => Ok(Some(*b)),
        _ => Err("invalid_nullable_bool_field"),
    }
}

fn validate_cli_gate_and_candidate(gate: &JsonVal, cand: &JsonVal) -> Result<(), &'static str> {
    if gate.field_str("requestSchema") != Some("nnanything.unified-step.v1")
        || gate.field_bool("candidateGroupEnumerationComplete") != Some(true)
    {
        return Err("cli_gate_rejected");
    }
    match gate.field_f64("unassessedScopeCount") {
        Some(n) if n.is_finite() && n == 0.0 => {}
        _ => return Err("cli_gate_rejected"),
    }
    let allowed_scope = gate
        .field_str("allowedSandboxScopeRef")
        .filter(|s| !s.is_empty())
        .ok_or("missing_allowed_scope")?;
    let cref = cand
        .field_str("candidateRef")
        .filter(|s| !s.is_empty())
        .ok_or("invalid_candidate_ref")?;
    let _ = cref;
    if cand.field_str("candidateKind") != Some("action")
        || cand.field_str("optionSemantics") != Some("select")
    {
        return Err("invalid_candidate_contract");
    }
    let cand_scope = cand
        .field_str("scopeRef")
        .filter(|s| !s.is_empty())
        .ok_or("missing_candidate_scope")?;
    if cand_scope != allowed_scope {
        return Err("cli_scope_mismatch");
    }
    Ok(())
}

fn encode_cli_command_candidate(
    gate: &JsonVal,
    goal_state: &JsonVal,
    cand: &JsonVal,
    scorable_count: usize,
) -> Result<[f64; 64], &'static str> {
    validate_cli_gate_and_candidate(gate, cand)?;

    let gs_complete = goal_state
        .field_bool("goalStateObservationComplete")
        .ok_or("missing_goal_state_complete")?;
    let req_head = nullable_str_field(goal_state, "requestedHead")?;
    let native_tool = nullable_str_field(goal_state, "nativeSearchTool")?;
    let follow_up = nullable_bool_field(goal_state, "followUpRead")?;
    if gs_complete && (req_head.is_none() || native_tool.is_none() || follow_up.is_none()) {
        return Err("incomplete_goal_state_observation");
    }

    let head = cand.field_str("head").ok_or("missing_candidate_head")?;
    let param_complete = cand
        .field_bool("parameterSlotsComplete")
        .ok_or("missing_parameter_slots_complete")?;
    let prior_attempted = cand
        .field_bool("priorAttempted")
        .ok_or("missing_prior_attempted")?;
    let prior_failure = cand
        .field_bool("priorFailure")
        .ok_or("missing_prior_failure")?;

    let mut x = [0.0f64; 64];
    x[0] = 1.0;
    x[1] = 1.0;
    x[2] = 1.0;
    x[3] = 1.0;

    match req_head {
        None => {
            x[8] = 0.0;
            for i in 0..10 {
                x[22 + i] = 1.0;
            }
        }
        Some(h) => {
            let idx = stage0_head_index(h).ok_or("unknown_requested_head")?;
            x[8] = 1.0;
            x[12 + idx] = 1.0;
        }
    }

    match native_tool {
        None => {
            x[9] = 0.0;
            x[35] = 1.0;
            x[36] = 1.0;
            x[37] = 1.0;
        }
        Some(t) => {
            let code = native_search_tool_code(t).ok_or("unknown_native_search_tool")?;
            x[9] = 1.0;
            if code > 0 {
                x[32 + (code - 1)] = 1.0;
            }
        }
    }

    x[10] = if follow_up.is_some() { 1.0 } else { 0.0 };
    x[11] = if gs_complete { 1.0 } else { 0.0 };
    match follow_up {
        None => x[39] = 1.0,
        Some(v) => x[38] = if v { 1.0 } else { 0.0 },
    }

    let is_control = matches!(head, "unsupported" | "DEFER" | "NOOP");
    x[if is_control { 41 } else { 40 }] = 1.0;
    if let Some(idx) = stage0_head_index(head) {
        x[42 + idx] = 1.0;
    } else if let Some(code) = native_search_tool_code(head) {
        if code == 0 {
            return Err("invalid_candidate_head");
        }
        x[55] = code as f64;
    } else {
        return Err("invalid_candidate_head");
    }

    x[52] = if param_complete { 1.0 } else { 0.0 };
    x[53] = if prior_attempted { 1.0 } else { 0.0 };
    x[54] = if prior_failure { 1.0 } else { 0.0 };
    x[56] = 1.0;
    x[57] = 1.0;
    x[58] = 1.0;
    x[59] = if scorable_count > 1 { 1.0 } else { 0.0 };
    x[60] = if scorable_count == 1 { 1.0 } else { 0.0 };
    Ok(x)
}

fn raw_property_slot(group: &str) -> Option<usize> {
    match group {
        "sessionCwd" => Some(12),
        "directoryEntries" => Some(13),
        "pathAbsolute" => Some(14),
        "pathRelative" => Some(15),
        "pathParts" => Some(16),
        "entryInspect" => Some(17),
        "unregistered" => Some(18),
        _ => None,
    }
}

fn raw_predicate_slot(kind: &str) -> Option<usize> {
    match kind {
        "observe" => Some(19),
        "equals" => Some(20),
        "unregistered" => Some(21),
        _ => None,
    }
}

fn encode_cli_raw_command_candidate(
    gate: &JsonVal,
    goal_state: &JsonVal,
    cand: &JsonVal,
    scorable_count: usize,
) -> Result<[f64; 64], &'static str> {
    validate_cli_gate_and_candidate(gate, cand)?;

    let gs_complete = goal_state
        .field_bool("goalStateObservationComplete")
        .ok_or("missing_goal_state_complete")?;
    let prop_group = nullable_str_field(goal_state, "propertyGroup")?;
    let pred_kind = nullable_str_field(goal_state, "predicateKind")?;
    let has_fresh = nullable_bool_field(goal_state, "hasFreshEvidence")?;
    let cond_holds = nullable_bool_field(goal_state, "requiredConditionHolds")?;
    let unresolved = nullable_bool_field(goal_state, "hasUnresolvedBinding")?;
    let has_dest = nullable_bool_field(goal_state, "hasDestinationRef")?;
    let native_tool = nullable_str_field(goal_state, "nativeSearchTool")?;
    let follow_up = nullable_bool_field(goal_state, "followUpRead")?;
    if gs_complete
        && (prop_group.is_none()
            || pred_kind.is_none()
            || has_fresh.is_none()
            || cond_holds.is_none()
            || unresolved.is_none()
            || has_dest.is_none()
            || native_tool.is_none()
            || follow_up.is_none())
    {
        return Err("incomplete_raw_goal_state");
    }

    let head = cand.field_str("head").ok_or("missing_candidate_head")?;
    let param_complete = cand
        .field_bool("parameterSlotsComplete")
        .ok_or("missing_parameter_slots_complete")?;
    let prior_attempted = cand
        .field_bool("priorAttempted")
        .ok_or("missing_prior_attempted")?;
    let prior_failure = cand
        .field_bool("priorFailure")
        .ok_or("missing_prior_failure")?;

    let mut x = [0.0f64; 64];
    x[0] = 1.0;
    x[1] = 1.0;
    x[2] = 1.0;
    x[3] = 1.0;
    x[8] = if prop_group.is_some() && pred_kind.is_some() { 1.0 } else { 0.0 };

    match prop_group {
        None => x[26] = 1.0,
        Some(g) => x[raw_property_slot(g).ok_or("unknown_property_group")?] = 1.0,
    }
    match pred_kind {
        None => x[27] = 1.0,
        Some(k) => x[raw_predicate_slot(k).ok_or("unknown_predicate_kind")?] = 1.0,
    }
    for (val, v_slot, m_slot) in [
        (has_fresh, 22usize, 28usize),
        (cond_holds, 23, 29),
        (unresolved, 24, 30),
        (has_dest, 25, 31),
    ] {
        match val {
            None => x[m_slot] = 1.0,
            Some(b) => x[v_slot] = if b { 1.0 } else { 0.0 },
        }
    }

    match native_tool {
        None => {
            x[9] = 0.0;
            x[35] = 1.0;
            x[36] = 1.0;
            x[37] = 1.0;
        }
        Some(t) => {
            let code = native_search_tool_code(t).ok_or("unknown_native_search_tool")?;
            x[9] = 1.0;
            if code > 0 {
                x[32 + (code - 1)] = 1.0;
            }
        }
    }
    x[10] = if follow_up.is_some() { 1.0 } else { 0.0 };
    x[11] = if gs_complete { 1.0 } else { 0.0 };
    match follow_up {
        None => x[39] = 1.0,
        Some(v) => x[38] = if v { 1.0 } else { 0.0 },
    }

    let is_control = matches!(head, "unsupported" | "DEFER" | "NOOP");
    x[if is_control { 41 } else { 40 }] = 1.0;
    if let Some(idx) = stage0_head_index(head) {
        x[42 + idx] = 1.0;
    } else if let Some(code) = native_search_tool_code(head) {
        if code == 0 {
            return Err("invalid_candidate_head");
        }
        x[55] = code as f64;
    } else {
        return Err("invalid_candidate_head");
    }

    x[52] = if param_complete { 1.0 } else { 0.0 };
    x[53] = if prior_attempted { 1.0 } else { 0.0 };
    x[54] = if prior_failure { 1.0 } else { 0.0 };
    x[56] = 1.0;
    x[57] = 1.0;
    x[58] = 1.0;
    x[59] = if scorable_count > 1 { 1.0 } else { 0.0 };
    x[60] = if scorable_count == 1 { 1.0 } else { 0.0 };
    Ok(x)
}

pub fn adaptive_decide<F: Fn(&[f64; 64]) -> f64>(
    encoder_version: &str,
    body: &JsonVal,
    forward: &F,
) -> Result<String, &'static str> {
    match encoder_version {
        "nnanything.browser.l2-search-result-links.encoder.v1" => {
            let cands = body.field("candidates").and_then(|v| v.as_arr()).ok_or("missing_candidates")?;
            let min_score = body.field_f64("minScore").unwrap_or(0.5);
            let mut items = Vec::new();
            for c in cands {
                if c.field_bool("foregroundVisible") != Some(true) {
                    continue;
                }
                let sc = forward(&encode_result_link(c));
                if sc >= min_score {
                    let link_ref = c.field_str("linkRef").unwrap_or("");
                    items.push((link_ref.to_string(), sc));
                }
            }
            items.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
            let json_items: Vec<String> = items
                .iter()
                .map(|(r, s)| format!("{{\"linkRef\":{},\"score\":{:.17}}}", escape_json_str(r), s))
                .collect();
            Ok(format!("{{\"selected\":[{}]}}", json_items.join(",")))
        }
        "nnanything.browser.l2-pagination-control.encoder.v1" => {
            let cands = body.field("candidates").and_then(|v| v.as_arr()).ok_or("missing_candidates")?;
            let mut items = Vec::new();
            for c in cands {
                if c.field_bool("foregroundVisible") != Some(true) {
                    continue;
                }
                let sc = forward(&encode_pagination(c));
                let ctrl_ref = c.field_str("controlRef").unwrap_or("");
                items.push(format!("{{\"controlRef\":{},\"score\":{:.17}}}", escape_json_str(ctrl_ref), sc));
            }
            Ok(format!("{{\"scored\":[{}]}}", items.join(",")))
        }
        "nnanything.browser.l2-dedup-relation.encoder.v1" => {
            let st = body.field("state").unwrap_or(body);
            let opts = ["duplicate", "distinct"];
            let vecs = [encode_dedup(st, 0), encode_dedup(st, 1)];
            let ranked = softmax_top(&opts, &vecs, forward);
            let is_dup = ranked[0].0 == "duplicate";
            Ok(format!("{{\"isDuplicate\":{},\"probability\":{:.17}}}", is_dup, ranked[0].1))
        }
        "nnanything.browser.l2-page-bottom.encoder.v1" => {
            let st = body.field("state").unwrap_or(body);
            let opts = ["at_bottom", "not_at_bottom"];
            let vecs = [encode_page_bottom(st, 0), encode_page_bottom(st, 1)];
            let ranked = softmax_top(&opts, &vecs, forward);
            let at_prob = ranked.iter().find(|r| r.0 == "at_bottom").map(|r| r.1).unwrap_or(0.0);
            Ok(format!("{{\"atBottom\":{},\"bottomSignal\":{:.17}}}", at_prob >= 0.5, at_prob))
        }
        "nnanything.browser.l2-count-satisfaction.encoder.v1" => {
            let st = body.field("state").unwrap_or(body);
            let opts = ["satisfied", "continue_collecting", "unsatisfied_reached_end", "blocked_obstacle"];
            let vecs: Vec<[f64; 64]> = (0..opts.len()).map(|i| encode_count_satisfaction(st, i)).collect();
            let ranked = softmax_top(&opts, &vecs, forward);
            Ok(format!("{{\"state\":{},\"probability\":{:.17}}}", escape_json_str(ranked[0].0), ranked[0].1))
        }
        "nnanything.browser.l2-page-action.encoder.v1" => {
            let st = body.field("state").unwrap_or(body);
            let opts = ["scroll_current_page", "seek_next_page", "stop_satisfied", "stop_reached_end", "stop_obstacle"];
            let vecs: Vec<[f64; 64]> = (0..opts.len()).map(|i| encode_page_action(st, i)).collect();
            let ranked = softmax_top(&opts, &vecs, forward);
            Ok(format!("{{\"action\":{},\"probability\":{:.17}}}", escape_json_str(ranked[0].0), ranked[0].1))
        }
        "nnanything.browser.l2-comment-block.encoder.v1" => {
            let cands = body.field("candidates").and_then(|v| v.as_arr()).ok_or("missing_candidates")?;
            let min_score = body.field_f64("minScore").unwrap_or(0.5);
            let mut items = Vec::new();
            for c in cands {
                if c.field_bool("foregroundVisible") != Some(true) {
                    continue;
                }
                let sc = forward(&encode_comment_block(c));
                if sc >= min_score {
                    let bref = c.field_str("blockRef").unwrap_or("");
                    items.push((bref.to_string(), sc));
                }
            }
            items.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
            let json_items: Vec<String> = items
                .iter()
                .map(|(r, s)| format!("{{\"blockRef\":{},\"score\":{:.17}}}", escape_json_str(r), s))
                .collect();
            Ok(format!("{{\"selected\":[{}]}}", json_items.join(",")))
        }
        "nnanything.browser.l2-comment-role.encoder.v1" => {
            let inputs = body.field("inputs").and_then(|v| v.as_arr()).ok_or("missing_inputs")?;
            let opts = ["top_level_comment", "nested_reply", "op_top_level_comment", "op_nested_reply"];
            let mut items = Vec::new();
            for inp in inputs {
                let vecs: Vec<[f64; 64]> = (0..opts.len()).map(|i| encode_comment_role(inp, i)).collect();
                let ranked = softmax_top(&opts, &vecs, forward);
                let role = ranked[0].0;
                let level = if role == "nested_reply" || role == "op_nested_reply" { 2 } else { 1 };
                let is_op = role == "op_top_level_comment" || role == "op_nested_reply";
                items.push(format!(
                    "{{\"role\":{},\"level\":{},\"isOpReply\":{},\"probability\":{:.17}}}",
                    escape_json_str(role),
                    level,
                    is_op,
                    ranked[0].1
                ));
            }
            Ok(format!("{{\"roles\":[{}]}}", items.join(",")))
        }
        "nnanything.browser.l2-comment-control.encoder.v1" => {
            let controls = body.field("controls").and_then(|v| v.as_arr()).ok_or("missing_controls")?;
            let opts = ["expand_replies", "load_more_comments", "next_comment_page", "non_comment_control"];
            let mut items = Vec::new();
            for ctrl in controls {
                let vecs: Vec<[f64; 64]> = (0..opts.len()).map(|i| encode_comment_control(ctrl, i)).collect();
                let ranked = softmax_top(&opts, &vecs, forward);
                let cref = ctrl.field_str("controlRef").unwrap_or("");
                items.push(format!(
                    "{{\"controlRef\":{},\"kind\":{},\"probability\":{:.17}}}",
                    escape_json_str(cref),
                    escape_json_str(ranked[0].0),
                    ranked[0].1
                ));
            }
            Ok(format!("{{\"controls\":[{}]}}", items.join(",")))
        }
        "nnanything.browser.l2-comment-bottom.encoder.v1" => {
            let st = body.field("state").unwrap_or(body);
            let opts = ["at_comment_bottom", "not_at_comment_bottom"];
            let vecs = [encode_comment_bottom(st, 0), encode_comment_bottom(st, 1)];
            let ranked = softmax_top(&opts, &vecs, forward);
            let at_prob = ranked.iter().find(|r| r.0 == "at_comment_bottom").map(|r| r.1).unwrap_or(0.0);
            Ok(format!("{{\"atCommentBottom\":{},\"bottomSignal\":{:.17}}}", at_prob >= 0.5, at_prob))
        }
        "nnanything.browser.l2-comment-action.encoder.v1" => {
            let st = body.field("state").unwrap_or(body);
            let opts = ["expand_replies", "click_load_more_or_next", "scroll_comments", "stop_satisfied", "stop_reached_end", "stop_obstacle"];
            let vecs: Vec<[f64; 64]> = (0..opts.len()).map(|i| encode_comment_action(st, i)).collect();
            let ranked = softmax_top(&opts, &vecs, forward);
            Ok(format!("{{\"action\":{},\"probability\":{:.17}}}", escape_json_str(ranked[0].0), ranked[0].1))
        }
        "nnanything.browser.l2-detail-content-block.encoder.v1" => {
            let blocks = body.field("blocks").and_then(|v| v.as_arr()).ok_or("missing_blocks")?;
            let opts = ["post_title", "post_author", "post_body", "non_post_chrome"];
            let mut items = Vec::new();
            for b in blocks {
                let vecs: Vec<[f64; 64]> = (0..opts.len()).map(|i| encode_detail_content_block(b, i)).collect();
                let ranked = softmax_top(&opts, &vecs, forward);
                let bref = b.field_str("blockRef").unwrap_or("");
                items.push(format!(
                    "{{\"blockRef\":{},\"role\":{},\"probability\":{:.17}}}",
                    escape_json_str(bref),
                    escape_json_str(ranked[0].0),
                    ranked[0].1
                ));
            }
            Ok(format!("{{\"blocks\":[{}]}}", items.join(",")))
        }
        "nnanything.browser.l2-auth-control.encoder.v1" => {
            let controls = body.field("controls").and_then(|v| v.as_arr()).ok_or("missing_controls")?;
            let opts = [
                "account_input",
                "password_input",
                "code_input",
                "send_code_button",
                "submit_auth_button",
                "checkin_button",
                "dismiss_modal_button",
                "non_auth_control",
            ];
            let mut items = Vec::new();
            for ctrl in controls {
                let vecs: Vec<[f64; 64]> = (0..opts.len()).map(|i| encode_auth_control(ctrl, i)).collect();
                let ranked = softmax_top(&opts, &vecs, forward);
                let cref = ctrl.field_str("controlRef").unwrap_or("");
                items.push(format!(
                    "{{\"controlRef\":{},\"kind\":{},\"probability\":{:.17}}}",
                    escape_json_str(cref),
                    escape_json_str(ranked[0].0),
                    ranked[0].1
                ));
            }
            Ok(format!("{{\"controls\":[{}]}}", items.join(",")))
        }
        "nnanything.browser.l2-auth-action.encoder.v1" => {
            let st = body.field("state").unwrap_or(body);
            let opts = [
                "dismiss_modal",
                "fill_credentials_and_submit",
                "click_checkin",
                "stop_already_done",
                "pause_needs_human",
            ];
            let vecs: Vec<[f64; 64]> = (0..opts.len()).map(|i| encode_auth_action(st, i)).collect();
            let ranked = softmax_top(&opts, &vecs, forward);
            Ok(format!("{{\"action\":{},\"probability\":{:.17}}}", escape_json_str(ranked[0].0), ranked[0].1))
        }
        "nnanything.browser.l2-ticket-control.encoder.v1" => {
            let controls = body.field("controls").and_then(|v| v.as_arr()).ok_or("missing_controls")?;
            let opts = [
                "from_station_input",
                "to_station_input",
                "train_date_input",
                "train_type_filter",
                "query_button",
                "book_enabled_button",
                "book_disabled_button",
                "passenger_checkbox",
                "seat_type_select",
                "submit_order_button",
                "dismiss_modal_button",
                "non_ticket_control",
            ];
            let mut items = Vec::new();
            for ctrl in controls {
                let vecs: Vec<[f64; 64]> = (0..opts.len()).map(|i| encode_ticket_control(ctrl, i)).collect();
                let ranked = softmax_top(&opts, &vecs, forward);
                let cref = ctrl.field_str("controlRef").unwrap_or("");
                items.push(format!(
                    "{{\"controlRef\":{},\"kind\":{},\"probability\":{:.17}}}",
                    escape_json_str(cref),
                    escape_json_str(ranked[0].0),
                    ranked[0].1
                ));
            }
            Ok(format!("{{\"controls\":[{}]}}", items.join(",")))
        }
        "nnanything.browser.l2-ticket-action.encoder.v1" => {
            let st = body.field("state").unwrap_or(body);
            let opts = [
                "dismiss_modal",
                "fill_query_and_search",
                "refresh_monitor_wait",
                "click_book",
                "prefill_passenger_and_seat",
                "dryrun_stop_before_pay",
                "pause_needs_human",
            ];
            let vecs: Vec<[f64; 64]> = (0..opts.len()).map(|i| encode_ticket_action(st, i)).collect();
            let ranked = softmax_top(&opts, &vecs, forward);
            Ok(format!("{{\"action\":{},\"probability\":{:.17}}}", escape_json_str(ranked[0].0), ranked[0].1))
        }
        "nnanything.cli.command-policy.encoder.v1" | "nnanything.cli.command-policy.raw.encoder.v1" => {
            let is_raw = encoder_version == "nnanything.cli.command-policy.raw.encoder.v1";
            let gate = body.field("gate").ok_or("missing_gate")?;
            let goal_state = body.field("goalState").ok_or("missing_goal_state")?;
            let cands = body
                .field("candidates")
                .and_then(|v| v.as_arr())
                .ok_or("missing_candidates")?;
            if cands.is_empty() {
                return Err("empty_candidates");
            }
            let scorable_count = cands.len();
            let mut seen_refs = HashSet::with_capacity(scorable_count);
            let mut scored: Vec<(String, String, f64)> = Vec::with_capacity(scorable_count);
            for cand in cands {
                let vec = if is_raw {
                    encode_cli_raw_command_candidate(gate, goal_state, cand, scorable_count)?
                } else {
                    encode_cli_command_candidate(gate, goal_state, cand, scorable_count)?
                };
                let cref = cand
                    .field_str("candidateRef")
                    .filter(|s| !s.is_empty())
                    .ok_or("invalid_candidate_ref")?;
                if !seen_refs.insert(cref) {
                    return Err("duplicate_candidate_ref");
                }
                let score = forward(&vec);
                let head = cand.field_str("head").unwrap_or("").to_string();
                scored.push((cref.to_string(), head, score));
            }
            let mut best_idx = 0usize;
            for (i, item) in scored.iter().enumerate() {
                if item.2 > scored[best_idx].2 {
                    best_idx = i;
                }
            }
            let json_items: Vec<String> = scored
                .iter()
                .map(|(cref, head, sc)| {
                    format!(
                        "{{\"candidateRef\":{},\"head\":{},\"score\":{:.17}}}",
                        escape_json_str(cref),
                        escape_json_str(head),
                        sc
                    )
                })
                .collect();
            Ok(format!(
                "{{\"chosen\":{{\"candidateRef\":{},\"head\":{},\"score\":{:.17}}},\"candidates\":[{}]}}",
                escape_json_str(&scored[best_idx].0),
                escape_json_str(&scored[best_idx].1),
                scored[best_idx].2,
                json_items.join(",")
            ))
        }
        _ => Err("unsupported_encoder_version"),
    }
}
