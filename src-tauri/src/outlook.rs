//! Outlook COM連携。
//!
//! windows-rs + winsafe(late-bound IDispatch自動化)でOutlookの予定を取得する。
//! COMはCOMアパートメント(STA)に紐づくため、専用スレッドを1本立てて
//! そこでCoInitializeEx済みの状態を保ち、以降のOutlook操作はすべて
//! そのスレッド上で処理する(呼び出し側のスレッドをブロックしないため)。

use serde_json::{Value, json};
use std::sync::OnceLock;
use std::sync::mpsc as std_mpsc;
use std::thread;
use tokio::sync::oneshot;
use winsafe::prelude::*;
use winsafe::{self as w, co};
use windows::Win32::System::Variant::VARIANT as AutomationValue;

mod automation;
pub(crate) mod fields;
pub(crate) mod series_store;
pub(crate) use series_store::apply_series_result;
pub mod recurrence;
pub mod reconcile;
#[cfg(test)]
#[path = "outlook/roundtrip_live_tests.rs"]
mod roundtrip_live_tests;
#[cfg(test)]
#[path = "outlook/outbound_live_tests.rs"]
mod outbound_live_tests;
mod calendars;
pub use calendars::{CalendarList, calendar_label};

const OL_FOLDER_CALENDAR: i32 = 9;
const OL_APPOINTMENT_CLASS: i32 = 26;
const SAFETY_MAX_ITEMS: i32 = 5000;

#[cfg(test)]
#[path = "outlook/enumeration_tests.rs"]
mod enumeration_tests;

fn meeting_status_is_active(status: i32) -> Result<bool, String> {
    // Outlook.OlMeetingStatus: 5=主催者側のキャンセル、7=受信したキャンセル。
    // 件名では判定しない。状態を確認できない場合は同期全体を中止して既存タスクを守る。
    match status {
        0 | 1 | 3 => Ok(true),
        5 | 7 => Ok(false),
        _ => Err(format!("Outlookの会議状態が不正です: {status}")),
    }
}

#[derive(Debug, Clone)]
pub struct OutlookEvent {
    pub end_date: Option<String>,
    pub outlook_details: Value,
    pub title: String,
    pub date: String,
    pub start_time: Option<String>,
    pub end_time: Option<String>,
    pub location: String,
    pub is_all_day: bool,
    pub outlook_series_id: String,
    pub outlook_occurrence_key: String,
    pub is_recurring: bool,
    pub recurrence: Value,
    pub meeting_url: Option<String>,
    pub remote: Option<reconcile::RemoteIdentity>,
}

/// COMで取得した範囲をそのまま削除判定にも使う。取得中に日付が変わっても再計算しない。
pub struct OutlookSnapshot {
    pub events: Vec<OutlookEvent>,
    pub range: OutlookSyncRange,
    pub calendar_ref: String,
    pub observations: Vec<reconcile::Observation>,
    pub cancelled: Vec<OutlookEvent>,
    pub legacy_removed: Vec<reconcile::legacy::Target>,
    pub warnings:Vec<String>,
}

#[derive(Debug, Clone, Copy)]
pub struct OutlookSyncRange {
    pub start: chrono::NaiveDateTime,
    pub end_exclusive: chrono::NaiveDateTime,
    starts_only: bool,
}

impl OutlookSyncRange {
    #[cfg(test)]
    fn assert_current_time_boundary() {
        let noon = chrono::NaiveDate::from_ymd_opt(2026, 10, 7).unwrap().and_hms_opt(12, 0, 0).unwrap();
        let range = Self::new(noon, 1);
        assert!(!range.contains(noon - chrono::Duration::minutes(1)));
        assert!(range.contains(noon));
    }
    pub fn new(now: chrono::NaiveDateTime, days_ahead: i64) -> Self {
        Self {
            start: now,
            end_exclusive: (now.date() + chrono::Duration::days(days_ahead.clamp(1, 365) + 1)).and_hms_opt(0, 0, 0).unwrap(),
            starts_only: true,
        }
    }

    pub fn dates(start: &str, end: &str) -> Result<Self, String> {
        let parse = |value: &str| chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d").map_err(|_| "Invalid date: use YYYY-MM-DD".to_string());
        let first = parse(start)?;
        let last = parse(end)?;
        if last < first { return Err("End date must not precede start date".into()); }
        if (last - first).num_days() > 365 { return Err("Select no more than 366 days".into()); }
        let next = last.succ_opt().ok_or("End date is out of range")?;
        Ok(Self { start: first.and_hms_opt(0,0,0).unwrap(), end_exclusive: next.and_hms_opt(0,0,0).unwrap(), starts_only: false })
    }

    pub fn start_key(self) -> String {
        date_key(self.start.date())
    }
    pub fn end_key(self) -> String {
        date_key(self.end_exclusive.date() - chrono::Duration::days(1))
    }

    pub fn contains(self, start: chrono::NaiveDateTime) -> bool {
        self.start <= start && start < self.end_exclusive
    }

    pub fn contains_task(self, date: &str, time: Option<&str>) -> bool {
        crate::event_data::date_time(date,time.unwrap_or("00:00")).is_ok_and(|start|self.contains(start))
    }

    pub fn accepts_new_event(self,event:&OutlookEvent)->bool{
        crate::event_data::range(&event.date,event.end_date.as_deref(),event.is_all_day,event.start_time.as_deref(),event.end_time.as_deref())
            .is_ok_and(|(start,end)| if self.starts_only {self.contains(start)}else{start<self.end_exclusive&&end>self.start})
    }

    fn restrict_filter(self) -> String {
        // Restrict is minute-precision; accepts_new_event applies the exact captured
        // boundary. Only an explicit date range includes already-started overlaps.
        let lower=if self.starts_only {"[Start] >="}else{"[End] >"};
        format!(
            "{lower} '{}' AND [Start] < '{}'",
            self.start.format("%m/%d/%Y %I:%M %p"),
            self.end_exclusive.format("%m/%d/%Y %I:%M %p")
        )
    }
}

pub struct AutomaticImport {
    pub conn: std::sync::Arc<std::sync::Mutex<rusqlite::Connection>>,
    pub generation: i64,
}

struct OutlookRequest {
    automatic: Option<AutomaticImport>,
    tracked: Vec<reconcile::Tracked>,
    legacy:Vec<reconcile::legacy::Target>,
    calendar_name: String,
    range: OutlookSyncRange,
    reply: oneshot::Sender<Result<OutlookSnapshot, String>>,
}

#[derive(Clone)]
pub struct WriteRequest {
    pub authorization: Option<WriteAuthorization>,
    pub remote: Option<reconcile::RemoteIdentity>,
    pub force: bool,
    pub restore_deleted: bool,
    pub operation: String,
    pub payload: crate::outlook_jobs::WritePayload,
    pub calendar_name: String,
    pub entry_id: Option<String>,
    pub store_id: Option<String>,
    pub external_key: String,
}

#[derive(Clone)]
pub struct WriteAuthorization {pub conn:std::sync::Arc<std::sync::Mutex<rusqlite::Connection>>,pub revision:i64}

#[derive(Default)]
pub struct WriteIdentity { pub deleted_existing: bool, pub remote: Option<reconcile::RemoteIdentity>, pub entry_id: String, pub store_id: String, pub occurrence_key: String, pub series_id: String }

enum WorkerRequest { Series(Box<recurrence::SeriesEditRequest>,WriteAuthorization,String,oneshot::Sender<Result<recurrence::SeriesEditResult,String>>), Fetch(OutlookRequest), Write(Box<WriteRequest>, oneshot::Sender<Result<WriteIdentity, String>>), Calendars(oneshot::Sender<Result<CalendarList,String>>) }

impl WorkerRequest {
    fn fail(self, message: String) {
        match self {Self::Series(_,_,_,reply)=>{let _=reply.send(Err(message));}, Self::Calendars(reply) => {let _=reply.send(Err(message));}, Self::Fetch(request) => { let _ = request.reply.send(Err(message)); }, Self::Write(_, reply) => { let _ = reply.send(Err(message)); } }
    }
}

static WORKER: OnceLock<std_mpsc::Sender<WorkerRequest>> = OnceLock::new();

#[test]
fn current_time_excludes_past_starts() { OutlookSyncRange::assert_current_time_boundary(); }

fn worker_sender() -> std_mpsc::Sender<WorkerRequest> {
    WORKER
        .get_or_init(|| {
            let (tx, rx) = std_mpsc::channel::<WorkerRequest>();
            thread::Builder::new()
                .name("outlook-com-worker".into())
                .spawn(move || outlook_worker_loop(rx))
                .expect("spawn outlook COM worker thread");
            tx
        })
        .clone()
}

fn outlook_worker_loop(rx: std_mpsc::Receiver<WorkerRequest>) {
    let com_guard = w::CoInitializeEx(co::COINIT::APARTMENTTHREADED | co::COINIT::DISABLE_OLE1DDE);
    let _com_guard = match com_guard {
        Ok(g) => g,
        Err(e) => {
            let msg = format!("CoInitializeEx に失敗しました: {e}");
            for req in rx {
                req.fail(msg.clone());
            }
            return;
        }
    };
    for req in rx {
        match req {
            WorkerRequest::Series(request,authorization,task_id,reply)=>{let result=(||{
                let conn=authorization.conn.lock().map_err(|_|"Database lock failed")?;
                if !crate::outlook_jobs::write_is_authorized(&conn,&task_id,"series",authorization.revision).map_err(|e|e.to_string())?{return Err("Outlookへの送信は停止しています".into());}
                let ns=automation::object_method(&connect_outlook()?,"GetNamespace",&[AutomationValue::from("MAPI")])?;
                recurrence::execute(&ns,&request)
            })();let _=reply.send(result);},
            WorkerRequest::Calendars(reply) => {let _=reply.send(calendars::discover());},
            WorkerRequest::Fetch(req) => {
                let result = (|| {
                    // An import may be queued behind a write on this STA thread.
                    if let Some(check) = req.automatic {
                        let db = check.conn.lock().map_err(|_| "Database lock failed")?;
                        if crate::data_changes::import_generation(&db).map_err(|e| e.to_string())? != check.generation {
                            return Err("Outlook自動同期の設定が変更されました".into());
                        }
                    }
                    let mut snapshot = get_outlook_events(&req.calendar_name, req.range)?;
                    reconcile::adopt_legacy(&mut snapshot, &req.calendar_name, req.legacy);
                    snapshot.observations = reconcile::observe(req.tracked, &snapshot.events, &snapshot.cancelled);
                    Ok(snapshot)
                })();
                let _ = req.reply.send(result);
            }
            WorkerRequest::Write(request, reply) => { let _ = reply.send(write_outlook_event(&request)); },
        }
    }
    // _com_guardのDropでCoUninitializeが呼ばれる(ここまでスレッド生存)。
}

/// Outlookカレンダーから予定一覧を取得する(F-OUTLOOK-001, 002, 005)。
/// ブロッキングCOM呼び出しは専用ワーカースレッドへ委譲し、HTTPサーバー
/// 側のtokioランタイムをブロックしない。
#[cfg(test)]
pub async fn fetch_events(
    calendar_name: String,
    days_ahead: i64,
) -> Result<OutlookSnapshot, String> {
    fetch_events_in_range(calendar_name, OutlookSyncRange::new(chrono::Local::now().naive_local(), days_ahead)).await
}

#[cfg(test)]
pub async fn fetch_events_in_range(calendar_name: String, range: OutlookSyncRange) -> Result<OutlookSnapshot, String> {
    fetch_for_sync(calendar_name,range,Vec::new()).await
}
#[cfg(test)]
pub async fn fetch_for_sync(calendar_name: String, range: OutlookSyncRange, tracked: Vec<reconcile::Tracked>) -> Result<OutlookSnapshot, String> {
    fetch_reconcile(calendar_name,range,tracked,Vec::new(),None).await
}
pub async fn fetch_reconcile(
    calendar_name: String, range: OutlookSyncRange, tracked: Vec<reconcile::Tracked>,
    legacy: Vec<reconcile::legacy::Target>, automatic: Option<AutomaticImport>,
) -> Result<OutlookSnapshot, String> {
    let tx = worker_sender();
    let (reply_tx, reply_rx) = oneshot::channel();
    tx.send(WorkerRequest::Fetch(OutlookRequest {
        tracked,legacy,automatic,
        calendar_name,
        range,
        reply: reply_tx,
    }))
    .map_err(|_| "Outlookワーカースレッドが終了しています".to_string())?;
    reply_rx
        .await
        .map_err(|_| "Outlookワーカーからの応答がありませんでした".to_string())?
}

pub async fn fetch_calendars() -> Result<CalendarList,String> {
    let (reply,response)=oneshot::channel();
    worker_sender().send(WorkerRequest::Calendars(reply)).map_err(|_|"Outlook worker stopped")?;
    response.await.map_err(|_|"Outlook worker did not return a response")?
}

pub async fn edit_series(request:recurrence::SeriesEditRequest,authorization:WriteAuthorization,task_id:String)->Result<recurrence::SeriesEditResult,String>{
    let(reply,response)=oneshot::channel();worker_sender().send(WorkerRequest::Series(Box::new(request),authorization,task_id,reply)).map_err(|_|"Outlook worker stopped")?;
    response.await.map_err(|_|"Outlook worker did not return a response")?
}
pub async fn write_event(request: WriteRequest) -> Result<WriteIdentity,String> {
    let (reply, response) = oneshot::channel();
    worker_sender().send(WorkerRequest::Write(Box::new(request),reply)).map_err(|_| "Outlook worker stopped")?;
    response.await.map_err(|_| "Outlook worker did not return a response")?
}

const TASK_KEY_PROPERTY: &str = "TCPlusTaskKey";

#[cfg(test)]
fn imported_memo(body: &str, location: &str, managed: bool) -> String {
    if managed { body.to_string() } else { location.to_string() }
}

#[test]
fn managed_appointments_preserve_body_as_task_memo() {
    assert_eq!(imported_memo("User memo","Room A",true),"User memo");
    assert_eq!(imported_memo("External body","Room A",false),"Room A");
}

fn task_property(item: &w::IDispatch) -> Result<Option<String>,String> {
    let properties=automation::object_get(item,"UserProperties")?;
    match invoke_optional_dispatch(&properties,"Find",&[AutomationValue::from(TASK_KEY_PROPERTY),AutomationValue::from(true)])? {
        Some(property)=>{
            let value=automation::get(&property,"Value")?;
            if unsafe {value.Anonymous.Anonymous.vt} != windows::Win32::System::Variant::VT_BSTR {return Ok(None);}
            let text=windows::core::BSTR::try_from(&value).map_err(|error|format!("Outlook Value: {error}"))?.to_string();
            Ok((!text.is_empty()).then_some(text))
        },
        None=>Ok(None),
    }
}

fn outlook_date(date: &str, time: &str) -> Result<AutomationValue,String> {
    use chrono::{Datelike,Timelike};
    let day = chrono::NaiveDate::parse_from_str(date,"%Y-%m-%d").map_err(|_| "Invalid appointment date")?;
    let value = if time == "24:00" { day.succ_opt().ok_or("Invalid appointment end")?.and_hms_opt(0,0,0).unwrap() } else {
        day.and_time(crate::event_data::clock(time)?)
    };
    let time=w::SYSTEMTIME { wYear:value.year() as u16,wMonth:value.month() as u16,wDay:value.day() as u16,wHour:value.hour() as u16,wMinute:value.minute() as u16,wSecond:value.second() as u16,..Default::default() };
    let date=w::SystemTimeToVariantTime(&time).map_err(|error|format!("Outlook date conversion: {error}"))?;
    let mut result=AutomationValue::from(date);
    // VT_DATE and VT_R8 share their f64 payload; no pointer ownership changes.
    unsafe {(*result.Anonymous.Anonymous).vt=windows::Win32::System::Variant::VT_DATE;}
    Ok(result)
}

/// winsafe 0.0.28 passes a null pointer to SysAllocString for an empty
/// string and reports E_OUTOFMEMORY before Invoke. Windows VARIANT preserves
/// the empty BSTR, so clearing a memo works as well as writing Unicode text.
fn put_outlook_text(item: &w::IDispatch, property: &str, text: &str) -> Result<(), String> {
    automation::put(item,property,AutomationValue::from(text))
}

fn write_outlook_event(request: &WriteRequest) -> Result<WriteIdentity,String> {
    let authorization=request.authorization.as_ref().map(|gate|gate.conn.lock().map_err(|_|"Database lock failed")).transpose()?;
    if let (Some(conn),Some(gate))=(&authorization,&request.authorization) && !crate::outlook_jobs::write_is_authorized(conn,&request.payload.task_id,&request.operation,gate.revision).map_err(|e|e.to_string())?{return Err("Outlookへの送信は停止しています".into());}
    if !matches!(request.operation.as_str(),"upsert"|"delete"){return Err("Invalid Outlook write operation".into());}
    if request.operation=="upsert"{validate_write_precision(&request.payload)?;}
    if request.operation=="upsert" && let Some(reason)=request.remote.as_ref().and_then(|meta|meta.read_only.as_ref()){return Err(reason.clone());}
    let outlook=connect_outlook()?;
    let namespace=automation::object_method(&outlook,"GetNamespace",&[AutomationValue::from("MAPI")])?;
    let target_folder=if let Some(folder)=calendars::resolve(&namespace,&request.calendar_name)?{folder}else{find_calendar_folder(&namespace,&request.calendar_name)?};
    let track=reconcile::Tracked{id:request.payload.task_id.clone(),task_revision:None,job_revision:0,job_status:String::new(),operation:request.operation.clone(),external_key:request.external_key.clone(),calendar:request.calendar_name.clone(),entry_id:request.entry_id.clone(),store_id:request.store_id.clone(),remote:request.remote.clone(),enabled:true,subscribed:true,incoming_enabled:true,source_key:None};
    let mut found=reconcile::find_item(&namespace,&track)?;
    let restoring=found.is_none()&&request.operation=="upsert"&&request.restore_deleted;
    if restoring {found=Some(reconcile::restore_original(&namespace,&track,request.force)?);}
    if let Some(item)=&found {
        let (event,active)=reconcile::read_item(item,request.remote.as_ref().and_then(|meta|meta.occurrence_start.as_deref()),Some(&target_folder))?;
        if request.operation=="upsert" && let Some(reason)=event.remote.as_ref().and_then(|meta|meta.read_only.as_ref()){return Err(reason.clone());}
        if request.operation=="upsert"&&!active {return Err("競合: Outlookでキャンセルされています。Outlook側の状態を確認してください".into());}
        // A moved item must be saved before recording its persistent identity.
        if request.operation=="upsert"&&!restoring&&reconcile::payload_matches_event(&request.payload,&event) {
            return saved_identity(event,request.remote.as_ref());
        }
        if !request.force&&!restoring&&request.remote.is_none()&&!reconcile::payload_matches_event(&request.payload,&event) {
            return Err("競合: 前回同期の比較情報がないため上書きを保留しました。内容を確認し「再試行」でアプリ側を優先してください".into());
        }
        if !request.force && !restoring && (request.operation!="upsert"||!reconcile::payload_matches_event(&request.payload,&event)) && request.remote.as_ref().is_some_and(|old|event.remote.as_ref().is_some_and(|new|!reconcile::same_content_version(&old.version,&new.version))) {
            return Err("競合: Outlook側でも変更されています。「再試行」でアプリ側の内容を優先します".into());
        }
    }else if request.operation=="upsert" && (request.remote.as_ref().is_some_and(|meta|meta.imported)||(!request.force&&request.entry_id.is_some())) {
        return Err("競合: Outlook側で削除されています。元の予定を確認してください。アプリ作成の予定は「再試行」で再登録します".into());
    }
    if request.operation=="delete" {
        let deleted_existing=found.is_some();
        if let Some(item)=found {automation::method(&item,"Delete",&[])?;}
        return Ok(WriteIdentity{deleted_existing,..Default::default()});
    }
    let creating_native=found.is_none()&&request.payload.recurrence.get("native").is_some_and(|v|!v.is_null());
    let item=if let Some(item)=found {item}else{
        let folder=if let Some(folder)=calendars::resolve(&namespace,&request.calendar_name)?{folder}else{find_calendar_folder(&namespace,&request.calendar_name)?};
        let items=automation::object_get(&folder,"Items")?;
        automation::object_method(&items,"Add",&[AutomationValue::from(1_i32)])?
    };
    let mut base=request.payload.clone();
    if creating_native&&let Some(template)=request.payload.recurrence.get("template"){
        base.title=template.get("title").and_then(Value::as_str).unwrap_or(&base.title).into();
        base.date=template.get("date").and_then(Value::as_str).unwrap_or(&base.date).into();
        base.end_date=template.get("endDate").and_then(Value::as_str).map(str::to_string);
        base.is_all_day=template.get("isAllDay").and_then(Value::as_bool).unwrap_or(base.is_all_day);
        base.start_time=template.get("startTime").and_then(Value::as_str).map(str::to_string);
        base.end_time=template.get("endTime").and_then(Value::as_str).map(str::to_string);
        base.memo=template.get("memo").and_then(Value::as_str).unwrap_or(&base.memo).into();
        base.outlook_details=template.get("outlookDetails").cloned().unwrap_or(base.outlook_details);
    }
    apply_payload(&item,&base)?;
    if creating_native{recurrence::apply(&item,&request.payload.recurrence)?;}
    if !request.remote.as_ref().is_some_and(|meta|meta.imported) {
        let properties=automation::object_get(&item,"UserProperties")?;
        let property=match invoke_optional_dispatch(&properties,"Find",&[AutomationValue::from(TASK_KEY_PROPERTY),AutomationValue::from(true)])? {
            Some(property)=>property,
            None=>automation::object_method(&properties,"Add",&[AutomationValue::from(TASK_KEY_PROPERTY),AutomationValue::from(1_i32),AutomationValue::from(true)])?,
        };
        put_outlook_text(&property,"Value",&request.external_key)?;
    }
    automation::method(&item,"Save",&[])?;
    let mut original=None;
    let item=if creating_native{
        let day=request.payload.recurrence.get("occurrenceDate").and_then(Value::as_str).unwrap_or(&request.payload.date);
        let at=crate::event_data::date_time(day,if base.is_all_day{"00:00"}else{base.start_time.as_deref().ok_or("Start missing")?})?;
        original=Some(at.format("%Y-%m-%dT%H:%M:%S").to_string());
        let pattern=automation::object_method(&item,"GetRecurrencePattern",&[])?;
        let occurrence=automation::object_method(&pattern,"GetOccurrence",&[outlook_date(&date_key(at.date()),&time_key(at))?])?;
        let (event,_)=reconcile::read_item(&occurrence,original.as_deref(),Some(&target_folder))?;
        if !reconcile::payload_matches_event(&request.payload,&event){apply_payload(&occurrence,&request.payload)?;automation::method(&occurrence,"Save",&[])?;}
        occurrence
    }else{item};
    let (saved,active)=reconcile::read_item(&item,original.as_deref().or_else(||request.remote.as_ref().and_then(|meta|meta.occurrence_start.as_deref())),Some(&target_folder))?;
    if !active{return Err("競合: 保存中にOutlook側でキャンセルされました。Outlookの状態を確認してください".into());}
    saved_identity(saved,request.remote.as_ref())
}
pub(super) fn apply_payload(item:&w::IDispatch,payload:&crate::outlook_jobs::WritePayload)->Result<(),String>{
    validate_write_precision(payload)?;
    let (start,end)=crate::event_data::range(&payload.date,payload.end_date.as_deref(),payload.is_all_day,payload.start_time.as_deref(),payload.end_time.as_deref())?;
    crate::event_data::validate_details(&payload.outlook_details)?;
    fields::validate_time_zones(item,&payload.outlook_details)?;
    if reconcile::optional_string(item,"Subject")?!=payload.title{put_outlook_text(item,"Subject",&payload.title)?;}
    if reconcile::optional_string(item,"Body")?.replace("\r\n","\n").trim_end()!=payload.memo.replace("\r\n","\n").trim_end(){put_outlook_text(item,"Body",&payload.memo)?;}
    fields::apply(item,&payload.outlook_details)?;
    automation::put(item,"AllDayEvent",AutomationValue::from(payload.is_all_day))?;
    automation::put(item,"Start",outlook_date(&date_key(start.date()),&time_key(start))?)?;
    automation::put(item,"End",outlook_date(&date_key(end.date()),&time_key(end))?)?;
    Ok(())
}
pub(super) fn validate_write_precision(payload:&crate::outlook_jobs::WritePayload)->Result<(),String>{
    use chrono::Timelike;
    if !payload.is_all_day && [payload.start_time.as_deref(),payload.end_time.as_deref()].into_iter().flatten().any(|s|crate::event_data::date_time(&payload.date,s).is_ok_and(|t|t.second()!=0)){
        return Err("Classic OutlookはCOM経由の登録時に秒を分単位へ丸めるため、送信を保留しました。Calendarの入力は保持しています。秒を00にして保存するか、Outlookで編集してください".into());
    }
    Ok(())
}
fn saved_identity(saved:OutlookEvent,previous:Option<&reconcile::RemoteIdentity>)->Result<WriteIdentity,String>{
    let mut remote=saved.remote.ok_or("Saved Outlook appointment did not return identity")?;
    if let Some(old)=previous {remote.imported=old.imported;}
    Ok(WriteIdentity{deleted_existing:false,entry_id:remote.entry_id.clone(),store_id:remote.store_id.clone(),occurrence_key:saved.outlook_occurrence_key,series_id:saved.outlook_series_id,remote:Some(remote)})
}

fn connect_outlook() -> Result<w::IDispatch, String> {
    // Ignored tests are not permission to mutate a user's actual Outlook profile.
    // Set this only after explicit approval for that live test run.
    #[cfg(test)]
    if std::env::var("TCPLUS_RUN_LIVE_OUTLOOK_TESTS").as_deref()!=Ok("1") {
        return Err("実Outlookのテストは無効です。利用者の明示的な了承後にのみTCPLUS_RUN_LIVE_OUTLOOK_TESTS=1で有効化してください".into());
    }
    // 1) 既存起動中インスタンスへアタッチ(GetObject相当)。新規アクティブ化より
    //    Outlookのオブジェクトモデルガードによる確認ダイアログが出にくいため優先する。
    if let Ok(disp) = try_get_active_outlook() {
        return Ok(disp);
    }
    // 2) 新規アクティブ化(CreateObject相当)
    let clsid = w::CLSIDFromProgID("Outlook.Application")
        .map_err(|e| format!("CLSIDFromProgID(Outlook.Application)に失敗しました: {e}"))?;
    w::CoCreateInstance::<w::IDispatch>(&clsid, None::<&w::IUnknown>, co::CLSCTX::LOCAL_SERVER)
        .map_err(|e| {
            format!(
                "Outlookアプリケーションに接続できません。\n確認事項:\n\
             1) New Outlook ではなく Classic Outlook を使用してください。\n\
             2) Outlookを一度手動起動し、初期設定/プロファイル作成を完了してください。\n\
             3) その後、アプリ側の同期を再実行してください。\n詳細: {e}"
            )
        })
}

/// `GetActiveObject`はwinsafeに未実装のため、windowsクレート側で直接呼び、
/// 得たIDispatchポインタの所有権をwinsafe側へ引き渡す。
fn try_get_active_outlook() -> Result<w::IDispatch, String> {
    use windows::Win32::System::Com::IDispatch as WinIDispatch;
    use windows::Win32::System::Ole::GetActiveObject;
    use windows::core::Interface;

    unsafe {
        let clsid =
            windows::Win32::System::Com::CLSIDFromProgID(windows::core::w!("Outlook.Application"))
                .map_err(|e| format!("CLSIDFromProgID(windows crate)に失敗しました: {e}"))?;
        let mut punk: Option<windows::core::IUnknown> = None;
        GetActiveObject(&clsid, None, &mut punk)
            .map_err(|e| format!("GetActiveObjectに失敗しました: {e}"))?;
        let unknown =
            punk.ok_or_else(|| "GetActiveObjectがオブジェクトを返しませんでした".to_string())?;
        let dispatch: WinIDispatch = unknown
            .cast()
            .map_err(|e| format!("IDispatchへのQueryInterfaceに失敗しました: {e}"))?;
        let raw = dispatch.into_raw(); // 所有権をwinsafe側へ移す(Releaseは呼ばれない)。
        Ok(w::IDispatch::from_ptr(raw))
    }
}

fn variant_to_i32(v: &w::Variant) -> Option<i32> {
    match v {
        w::Variant::I4(n) => Some(*n),
        w::Variant::I2(n) => Some(*n as i32),
        w::Variant::UI4(n) => Some(*n as i32),
        w::Variant::R8(n) => Some(*n as i32),
        _ => None,
    }
}

fn variant_to_opt_string(v: &w::Variant) -> Option<String> {
    match v {
        w::Variant::Bstr(s) if !s.is_empty() => Some(s.clone()),
        _ => None,
    }
}

fn variant_to_naive_datetime(v: &w::Variant) -> Option<chrono::NaiveDateTime> {
    match v {
        w::Variant::Date(st) => {
            chrono::NaiveDate::from_ymd_opt(st.wYear as i32, st.wMonth as u32, st.wDay as u32)?
                .and_hms_opt(st.wHour as u32, st.wMinute as u32, st.wSecond as u32)
        }
        _ => None,
    }
}

fn date_key(d: chrono::NaiveDate) -> String {
    d.format("%Y-%m-%d").to_string()
}
fn time_key(t: chrono::NaiveDateTime) -> String {
    use chrono::Timelike;
    t.format(if t.second()==0 {"%H:%M"}else{"%H:%M:%S"}).to_string()
}

fn find_calendar_folder(
    namespace: &w::IDispatch,
    calendar_name: &str,
) -> Result<w::IDispatch, String> {
    if let Some(folder) = calendars::resolve(namespace, calendar_name)? { return Ok(folder); }
    if is_default_calendar_name(calendar_name) {
        return default_calendar_folder(namespace);
    }
    resolve_named_calendar(
        calendar_name,
        lookup_named_calendar(namespace, calendar_name, false),
    )
}

fn is_default_calendar_name(name: &str) -> bool {
    name.eq_ignore_ascii_case("Calendar") || name == "予定表"
}

fn resolve_named_calendar<T>(name: &str, lookup: Result<Option<T>, String>) -> Result<T, String> {
    lookup?.ok_or_else(|| format!("指定された予定表「{name}」が見つかりません"))
}

fn default_calendar_folder(namespace: &w::IDispatch) -> Result<w::IDispatch, String> {
    automation::object_method(namespace,"GetDefaultFolder",&[AutomationValue::from(OL_FOLDER_CALENDAR)])
}

fn lookup_named_calendar(
    namespace: &w::IDispatch,
    calendar_name: &str,
    exact: bool,
) -> Result<Option<w::IDispatch>, String> {
    if calendar_name.trim().is_empty() {
        return Err("予定表名が空です".into());
    }
    let folders = namespace
        .invoke_get("Folders", &[])
        .map_err(|e| format!("Outlookのフォルダ一覧を取得できません: {e}"))?
        .unwrap_dispatch_opt()
        .ok_or_else(|| "Outlookのフォルダ一覧が不正です".to_string())?;
    let root_count = folder_count(&folders)?;
    let mut found = None;
    for i in 1..=root_count {
        let folder = folders
            .invoke_method("Item", &[&w::Variant::I4(i)])
            .map_err(|e| format!("Outlookのフォルダ{i}を取得できません: {e}"))?
            .unwrap_dispatch_opt()
            .ok_or_else(|| format!("Outlookのフォルダ{i}が不正です"))?;
        let subfolders = folder
            .invoke_get("Folders", &[])
            .map_err(|e| format!("Outlookの子フォルダ一覧を取得できません: {e}"))?
            .unwrap_dispatch_opt()
            .ok_or_else(|| "Outlookの子フォルダ一覧が不正です".to_string())?;
        let sub_count = folder_count(&subfolders)?;
        for j in 1..=sub_count {
            let subfolder = subfolders
                .invoke_method("Item", &[&w::Variant::I4(j)])
                .map_err(|e| format!("Outlookの子フォルダ{j}を取得できません: {e}"))?
                .unwrap_dispatch_opt()
                .ok_or_else(|| format!("Outlookの子フォルダ{j}が不正です"))?;
            let name_value = subfolder
                .invoke_get("Name", &[])
                .map_err(|e| format!("Outlookの子フォルダ名を取得できません: {e}"))?;
            let name = variant_to_opt_string(&name_value)
                .ok_or_else(|| "Outlookの子フォルダ名が不正です".to_string())?;
            let item_type = variant_to_i32(&subfolder.invoke_get("DefaultItemType",&[]).map_err(|e|e.to_string())?).ok_or("Cannot identify Outlook folder type")?;
            if item_type == 1 && if exact { name.eq_ignore_ascii_case(calendar_name) } else { name.contains(calendar_name) } {
                if found.is_some() {
                    return Err(format!(
                        "予定表名「{calendar_name}」に複数のフォルダが一致します"
                    ));
                }
                found = Some(subfolder.clone());
            }
            if item_type == 1 {
                // Secondary calendars are commonly children of the default calendar.
                let children = subfolder.invoke_get("Folders",&[]).map_err(|e|e.to_string())?.unwrap_dispatch_opt().ok_or("Calendar folders unavailable")?;
                for child_index in 1..=folder_count(&children)? {
                    let child = children.invoke_method("Item",&[&w::Variant::I4(child_index)]).map_err(|e|e.to_string())?.unwrap_dispatch_opt().ok_or("Calendar folder unavailable")?;
                    let child_name = variant_to_opt_string(&child.invoke_get("Name",&[]).map_err(|e|e.to_string())?).ok_or("Calendar name unavailable")?;
                    let child_type = variant_to_i32(&child.invoke_get("DefaultItemType",&[]).map_err(|e|e.to_string())?);
                    if child_type == Some(1) && if exact { child_name.eq_ignore_ascii_case(calendar_name) } else { child_name.contains(calendar_name) } {
                        if found.is_some() { return Err(format!("Multiple calendars match {calendar_name}")); }
                        found=Some(child);
                    }
                }
            }
        }
    }
    Ok(found)
}

fn folder_count(folders: &w::IDispatch) -> Result<i32, String> {
    let count = folders
        .invoke_get("Count", &[])
        .map_err(|e| format!("Outlookのフォルダ件数を取得できません: {e}"))?;
    let count =
        variant_to_i32(&count).ok_or_else(|| "Outlookのフォルダ件数が不正です".to_string())?;
    if !(0..=1000).contains(&count) {
        return Err("Outlookのフォルダ件数が安全上限を超えています".into());
    }
    Ok(count)
}

// unwrap_dispatchはDispatch以外だとpanicするため、探索コードでは
// panicしないOption版を使う(存在しないFolders等をエラーとして即打ち切らず、
// 既定フォルダへのフォールバックへ進めるため)。
trait UnwrapDispatchOpt {
    fn unwrap_dispatch_opt(&self) -> Option<w::IDispatch>;
}
impl UnwrapDispatchOpt for w::Variant {
    fn unwrap_dispatch_opt(&self) -> Option<w::IDispatch> {
        match self {
            w::Variant::Dispatch(d) => Some(d.clone()),
            _ => None,
        }
    }
}

fn extract_teams_meeting_url(body: &str) -> Option<String> {
    let idx = body.find("https://teams.microsoft.com/l/meetup-join/")?;
    let rest = &body[idx..];
    let end = rest
        .find(|c: char| c.is_whitespace() || c == '"' || c == '\'' || c == '<' || c == '>')
        .unwrap_or(rest.len());
    Some(rest[..end].to_string())
}

fn collect_bounded<T>(
    limit: usize,
    mut next: impl FnMut() -> Result<Option<T>, String>,
) -> Result<Vec<T>, String> {
    let mut items = Vec::new();
    loop {
        match next()? {
            None => return Ok(items),
            Some(_) if items.len() >= limit => {
                return Err(format!(
                    "Outlookの予定件数が安全上限({limit})を超えています"
                ));
            }
            Some(item) => items.push(item),
        }
    }
}

fn next_outlook_item(items: &w::IDispatch, method: &str) -> Result<Option<w::IDispatch>, String> {
    invoke_optional_dispatch(items, method, &[])
        .map_err(|error| format!("Outlookの予定列挙({method})に失敗しました: {error}"))
}

/// Find/GetFirst/GetNext can successfully return VT_DISPATCH with a null pointer.
/// Check that pointer before winsafe's Variant conversion, which otherwise AddRefs null.
fn invoke_optional_dispatch(items: &w::IDispatch, method: &str, params: &[AutomationValue]) -> Result<Option<w::IDispatch>, String> {
    automation::optional_method(items,method,params)
}

fn get_outlook_events(calendar_name: &str, range: OutlookSyncRange) -> Result<OutlookSnapshot, String> {
    let outlook = connect_outlook()?;
    let namespace = outlook
        .invoke_method("GetNamespace", &[&w::Variant::from_str("MAPI")])
        .map_err(|e| format!("GetNamespace('MAPI')に失敗しました: {e}"))?
        .unwrap_dispatch_opt()
        .ok_or_else(|| "GetNamespace('MAPI')に失敗しました".to_string())?;
    let calendar_folder = find_calendar_folder(&namespace, calendar_name)?;

    let items = calendar_folder
        .invoke_get("Items", &[])
        .map_err(|e| format!("Itemsコレクションの取得に失敗しました: {e}"))?
        .unwrap_dispatch_opt()
        .ok_or_else(|| "Itemsコレクションの取得に失敗しました".to_string())?;
    items
        .invoke_method("Sort", &[&w::Variant::from_str("[Start]")])
        .map_err(|e| format!("Outlookの予定を並べ替えられません: {e}"))?;
    items
        .invoke_put("IncludeRecurrences", &w::Variant::Bool(true))
        .map_err(|e| format!("繰り返し予定を取得できません: {e}"))?;

    // Restrict()でCOM側にて事前絞り込みする(全件イテレートは著しく遅いため)。
    // 失敗を空の予定表と扱うと既存予定が消えるため、取得そのものを中止する。
    let filter = range.restrict_filter();

    let filtered_items = items
        .invoke_method("Restrict", &[&w::Variant::from_str(&filter)])
        .map_err(|e| format!("Outlookの予定を絞り込めません: {e}"))?
        .unwrap_dispatch_opt()
        .ok_or_else(|| "Outlookの予定を絞り込めません".to_string())?;
    let mut first = true;
    let fetched_items = collect_bounded(SAFETY_MAX_ITEMS as usize, || {
        let method = if first { "GetFirst" } else { "GetNext" };
        first = false;
        next_outlook_item(&filtered_items, method)
    })?;

    let calendar_ref=calendars::identify(&calendar_folder)?;
    let mut events=Vec::new();let mut cancelled=Vec::new();
    for item in fetched_items {
        if automation::integer(&item,"Class")?!=OL_APPOINTMENT_CLASS {continue;}
        let (event,active)=reconcile::read_item(&item,None,Some(&calendar_folder))?;
        if !event.remote.as_ref().is_some_and(|meta|calendars::same_calendar(&meta.calendar,&calendar_ref)) {continue;}
        if !range.accepts_new_event(&event) {continue;}
        if active {events.push(event);}else{cancelled.push(event);}
    }
    Ok(OutlookSnapshot { events, range,calendar_ref,observations:Vec::new(),cancelled,legacy_removed:Vec::new(),warnings:Vec::new() })
}

#[cfg(test)]
mod sync_range_tests {
    use super::*;

    #[test]
    fn current_mode_excludes_ongoing_starts_but_explicit_range_includes_overlap() {
        let now=at("2026-10-13 13:00:30");
        let current=OutlookSyncRange::new(now,1);
        let explicit=OutlookSyncRange::dates("2026-10-13","2026-10-13").unwrap();
        let mut event=OutlookEvent{title:"Ongoing".into(),date:"2026-10-13".into(),end_date:Some("2026-10-13".into()),start_time:Some("12:00".into()),end_time:Some("14:00".into()),location:String::new(),outlook_details:json!({}),is_all_day:false,outlook_series_id:String::new(),outlook_occurrence_key:String::new(),is_recurring:false,recurrence:json!({"type":"none"}),meeting_url:None,remote:None};
        assert!(!current.accepts_new_event(&event),"now mode must not newly import a meeting already in progress");
        assert!(explicit.accepts_new_event(&event));
        for (start,want) in [("13:00:29",false),("13:00:30",true),("13:00:31",true)] {
            event.start_time=Some(start.into());assert_eq!(current.accepts_new_event(&event),want,"{start}");
        }
        event.date="2026-10-12".into();event.start_time=Some("22:00".into());
        assert!(!current.accepts_new_event(&event));assert!(explicit.accepts_new_event(&event),"a date range still imports a multi-day overlap");
        event.is_all_day=true;event.start_time=None;event.end_time=None;
        assert!(!current.accepts_new_event(&event));assert!(explicit.accepts_new_event(&event));
        event.date="2026-10-14".into();event.end_date=Some(event.date.clone());
        assert!(current.accepts_new_event(&event));assert!(!explicit.accepts_new_event(&event));
        let after_midnight=OutlookSyncRange::new(at("2026-10-14 00:00:01"),1);
        assert!(!after_midnight.accepts_new_event(&event),"capture the exact new-day start boundary");
    }

    #[test]
    fn cancelled_meeting_statuses_are_excluded_and_unknown_status_aborts() {
        for status in [0, 1, 3] {
            assert!(meeting_status_is_active(status).unwrap());
        }
        for status in [5, 7] {
            assert!(!meeting_status_is_active(status).unwrap());
        }
        for status in [-1, 2, 99] {
            assert!(meeting_status_is_active(status).is_err());
        }
    }

    #[test]
    fn cancelled_and_deleted_occurrences_are_removed_without_touching_other_tasks() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::migrate(&conn, "2026-09").unwrap();
        let events: Vec<_> = [
            "active",
            "cancelled-organizer",
            "cancelled-attendee",
            "cancelled-all-day",
            "deleted",
            "outside",
        ]
        .into_iter()
        .map(|key| OutlookEvent { end_date:None,outlook_details:json!({}),
            title: key.into(),
            date: if key == "outside" {
                "2026-09-01"
            } else {
                "2026-09-26"
            }
            .into(),
            start_time: Some("09:00".into()),
            end_time: Some("10:00".into()),
            location: String::new(),
            is_all_day: key == "cancelled-all-day",
            outlook_series_id: "shared-recurrence".into(),
            outlook_occurrence_key: key.into(),
            is_recurring: true,
            recurrence: json!({"type":"daily","until":"2026-10-01"}),
            remote: None, meeting_url: None,
        })
        .collect();
        crate::repositories::outlook_auto_sync(&conn, &events, "", "2026-09-01", "2026-10-01")
            .unwrap();
        conn.execute("INSERT INTO tasks (id,title,date,created_at,updated_at) VALUES ('manual','manual','2026-09-26','a','a')", []).unwrap();
        let remaining: Vec<_> = events[..4]
            .iter()
            .zip([3, 5, 7, 5])
            .filter_map(|(event, status)| {
                meeting_status_is_active(status)
                    .unwrap()
                    .then_some(event.clone())
            })
            .collect();
        let result = crate::repositories::outlook_auto_sync(
            &conn,
            &remaining,
            "",
            "2026-09-26",
            "2026-10-01",
        )
        .unwrap();
        assert_eq!(result.deleted, 4);
        let mut titles: Vec<_> = crate::repositories::tasks_list(&conn)
            .unwrap()
            .into_iter()
            .map(|row| row.title)
            .collect();
        titles.sort();
        assert_eq!(titles, ["active", "manual", "outside"]);
        let repeated = crate::repositories::outlook_auto_sync(
            &conn,
            &remaining,
            "",
            "2026-09-26",
            "2026-10-01",
        )
        .unwrap();
        assert_eq!((repeated.added, repeated.deleted), (0, 0));
    }

    #[test]
    fn custom_calendar_lookup_never_falls_back_on_missing_or_error() {
        assert!(is_default_calendar_name("Calendar"));
        assert!(is_default_calendar_name("予定表"));
        assert!(!is_default_calendar_name("Team Calendar"));
        assert!(resolve_named_calendar::<()>("Team Calendar", Ok(None)).is_err());
        let failure =
            resolve_named_calendar::<()>("Team Calendar", Err("COM lookup failed".into()));
        assert_eq!(failure.unwrap_err(), "COM lookup failed");
        assert!(resolve_named_calendar("Team Calendar", Ok(Some(7))).is_ok());
    }

    #[test]
    fn bounded_collector_requires_normal_end_and_never_returns_partial_results() {
        assert!(collect_bounded::<i32>(2, || Ok(None)).unwrap().is_empty());
        let mut calls = 0;
        let failed = collect_bounded(2, || {
            calls += 1;
            if calls == 1 {
                Ok(Some(1))
            } else {
                Err("COM failure".into())
            }
        });
        assert!(failed.is_err());
        let mut calls = 0;
        let exceeded = collect_bounded(2, || {
            calls += 1;
            Ok(Some(calls))
        });
        assert!(exceeded.is_err());
        let mut calls = 0;
        let complete = collect_bounded(2, || {
            calls += 1;
            Ok((calls <= 2).then_some(calls))
        })
        .unwrap();
        assert_eq!(complete, vec![1, 2]);
    }

    fn at(value: &str) -> chrono::NaiveDateTime {
        chrono::NaiveDateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S").unwrap()
    }

    #[test]
    fn fetching_again_in_the_afternoon_preserves_morning_and_ongoing_events() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::migrate(&conn, "2026-09").unwrap();
        let events: Vec<_> = [
            ("morning", "09:00", "10:00"),
            ("ongoing", "12:00", "14:00"),
            ("future", "15:00", "16:00"),
        ]
        .into_iter()
        .map(|(key, start, end)| OutlookEvent { end_date:None,outlook_details:json!({}),
            title: key.into(),
            date: "2026-09-25".into(),
            start_time: Some(start.into()),
            end_time: Some(end.into()),
            location: String::new(),
            is_all_day: false,
            outlook_series_id: key.into(),
            outlook_occurrence_key: key.into(),
            is_recurring: false,
            recurrence: json!({"type":"none"}),
            remote: None, meeting_url: None,
        })
        .collect();
        crate::repositories::outlook_auto_sync(&conn, &events, "", "2026-09-25", "2026-10-25")
            .unwrap();
        let now = at("2026-09-25 13:00:00");
        let range = OutlookSyncRange::new(now, 30);
        let fetched: Vec<_> = events
            .into_iter()
            .filter(|event| {
                let start = at(&format!(
                    "{} {}:00",
                    event.date,
                    event.start_time.as_deref().unwrap()
                ));
                range.contains(start)
            })
            .collect();
        let result = crate::repositories::outlook_sync_in_range(
            &conn,
            &fetched,
            "",
            range,
        )
        .unwrap();
        assert_eq!(
            result.deleted, 0,
            "時間が進んでも、Outlookに残る予定を削除しない"
        );
        assert_eq!(crate::repositories::tasks_list(&conn).unwrap().len(), 3);
    }

    #[test]
    fn range_includes_current_time_and_the_last_day() {
        let range = OutlookSyncRange::new(at("2026-09-25 13:00:00"), 1);
        assert!(!range.contains(at("2026-09-24 23:59:59")));
        assert!(!range.contains(at("2026-09-25 00:00:00")), "今日の終日予定は過去に開始");
        assert!(!range.contains(at("2026-09-25 09:00:00")), "過去に開始した予定");
        assert!(range.contains(at("2026-09-25 13:00:00")));
        assert!(
            range.contains(at("2026-09-26 23:59:59")),
            "終了日の最後まで"
        );
        assert!(!range.contains(at("2026-09-27 00:00:00")));
        assert_eq!(
            range.restrict_filter(),
            "[Start] >= '09/25/2026 01:00 PM' AND [Start] < '09/27/2026 12:00 AM'"
        );
        assert_eq!(
            (range.start_key(), range.end_key()),
            ("2026-09-25".into(), "2026-09-26".into())
        );
    }

    #[test]
    fn snapshot_keeps_its_fetch_dates_across_midnight_and_year_end() {
        let snapshot = OutlookSnapshot {
            events: vec![],
            calendar_ref:String::new(), observations:Vec::new(),cancelled:Vec::new(),legacy_removed:Vec::new(),warnings:Vec::new(),
            range: OutlookSyncRange::new(at("2026-12-31 23:59:59"), 1),
        };
        // 取得完了が翌日でも、呼び出し側はsnapshotの範囲を使う。
        assert_eq!(snapshot.range.start_key(), "2026-12-31");
        assert_eq!(snapshot.range.end_key(), "2027-01-01");
        assert_eq!(
            snapshot.range.restrict_filter(),
            "[Start] >= '12/31/2026 11:59 PM' AND [Start] < '01/02/2027 12:00 AM'"
        );
    }
}

#[cfg(test)]
mod live_tests {
    use super::*;

    // 実際に起動中のOutlookが必要な検証用テスト。通常のcargo testでは実行されず
    // (`cargo test -- --ignored`で明示実行)、CI/自動テストの対象外とする。
    // 読み取りのみで、Outlook側の予定表を作成・変更・削除することは一切ない。
    #[tokio::test]
    #[ignore]
    async fn live_connect_and_fetch_events_from_real_outlook() {
        // fetch_events経由(実運用と同じCoInitializeEx済みの専用ワーカースレッド)で呼ぶ。
        let snapshot = fetch_events("Calendar".to_string(), 30)
            .await
            .expect("Outlookからの取得に失敗しました");
        eprintln!("fetched {} events", snapshot.events.len());
        for e in snapshot.events.iter().take(10) {
            eprintln!(
                "title={:?} date={} start={:?} end={:?} all_day={} recurring={} key={:?} recurrence={} meeting_url={:?}",
                e.title,
                e.date,
                e.start_time,
                e.end_time,
                e.is_all_day,
                e.is_recurring,
                e.outlook_occurrence_key,
                e.recurrence,
                e.meeting_url
            );
        }
    }
}
