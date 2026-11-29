# 12306 Ticket Query, Monitor & Dry-Run Pre-fill App

## 1. 标准输入表单格式（`--form <query-form.json>`）

```json
{
  "fromStation": "深圳北",
  "fromCode": "IOQ",
  "toStation": "广州南",
  "toCode": "IZQ",
  "trainDate": "2026-11-29",
  "trainTypes": ["G", "D"],
  "targetTrains": ["G6018"],
  "seatPreference": "二等座",
  "passengers": ["张三"],
  "profileId": "Default"
}
```

- `trainTypes`：筛选车次类型（`G`/`D`/`C`/`Z`/`T`/`K`）。
- `trainDate`：选择出发日期（`YYYY-MM-DD`）。
- `targetTrains`：固定监控车次列表（可配合 `--max-refreshes <n>` 与 `--refresh-ms <ms>` 在灰色 `预订` 状态下定时刷新监控）。
- 默认严格 `dryRun: true`：只预填乘车人与席别，在 `#submitOrder_id`（提交订单/付款）前自动停下交还人类完成付款。

## 2. 状态机事件流转图

```mermaid
stateDiagram-v2
  [*] --> ObserveQueryPage : ticket.start
  ObserveQueryPage --> DismissModal : "dismiss_modal (弹窗出现)"
  DismissModal --> ObserveQueryPage : ticket.recheck
  ObserveQueryPage --> FillQueryBarrier : "fill_query_and_search (无序并行填出发/到达/日期/车型)"
  FillQueryBarrier --> ExecuteSearch : "createStateBarrierWatcher (字段完成且查询按钮未消失)"
  ExecuteSearch --> ObserveResultRow : ticket.recheck
  ObserveResultRow --> RefreshMonitorWait : "refresh_monitor_wait (目标车次 book_disabled_button)"
  RefreshMonitorWait --> ObserveResultRow : "ticket.refresh_due"
  ObserveResultRow --> ClickBook : "click_book (目标车次 book_enabled_button 且查询锚点仍在)"
  ClickBook --> PrefillConfirm : "confirmPassenger 出现"
  PrefillConfirm --> DryRunStop : "dryrun_stop_before_pay (预填完成，停止在付款前)"
  DryRunStop --> [*]
```
