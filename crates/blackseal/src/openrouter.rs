use std::{fmt, io, thread, time::Duration};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    docket,
    limits::{coerced, maybe_shown, rounded, shown},
    store::{parse, truthy},
    text,
};

const KEY_URL: &str = "https://openrouter.ai/api/v1/key";
const CREDITS_URL: &str = "https://openrouter.ai/api/v1/credits";
const TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Default, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Period {
    Daily,
    Weekly,
    #[default]
    Monthly,
    Total,
}

#[derive(Debug, Default, PartialEq, Serialize)]
pub struct Budget {
    #[serde(serialize_with = "maybe_shown")]
    pub amount: Option<f64>,
    pub period: Period,
}

#[derive(Debug)]
pub enum Error {
    BadBudget,
    NoKey,
    Rejected,
    Refused(String),
    Unexpected,
    Transport(io::Error),
}

impl fmt::Display for Error {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::BadBudget => {
                out.write_str("Enter a budget between $0.01 and $1,000,000, or leave blank.")
            }
            Self::NoKey => out.write_str("Add an OpenRouter API key first."),
            Self::Rejected => out.write_str("OpenRouter rejected this API key."),
            Self::Refused(message) => out.write_str(message),
            Self::Unexpected => out.write_str("Unexpected reply from OpenRouter."),
            Self::Transport(error) => error.fmt(out),
        }
    }
}

impl std::error::Error for Error {}

fn written(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Array(list) => list
            .iter()
            .map(|item| {
                if item.is_null() {
                    String::new()
                } else {
                    written(item)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
        other => other.to_string(),
    }
}

fn number(value: Option<&Value>) -> Option<f64> {
    match value {
        Some(list @ Value::Array(_)) => docket::number(&written(list)),
        other => coerced(other),
    }
    .filter(|number| number.is_finite())
}

fn number_or_none(value: Option<&Value>) -> Option<f64> {
    match value {
        None | Some(Value::Null | Value::Bool(_)) => None,
        Some(Value::String(text)) if text.is_empty() => None,
        other => number(other),
    }
}

pub fn valid_budget(input: &Value) -> Result<Budget, Error> {
    let period = input
        .get("period")
        .and_then(|period| Period::deserialize(period).ok())
        .filter(|_| input.get("period").is_some_and(Value::is_string))
        .unwrap_or_default();
    let amount = match input.get("amount") {
        None | Some(Value::Null) => None,
        Some(Value::String(typed)) if text::trim(typed).is_empty() => None,
        Some(typed) => Some(typed),
    };
    let Some(amount) = amount else {
        return Ok(Budget {
            amount: None,
            period,
        });
    };
    let amount = Some(amount)
        .filter(|amount| amount.is_number() || amount.is_string())
        .and_then(|amount| number(Some(amount)))
        .filter(|amount| (0.01..=1_000_000.0).contains(amount))
        .ok_or(Error::BadBudget)?;
    Ok(Budget {
        amount: Some(rounded(amount * 100.0) / 100.0),
        period,
    })
}

#[derive(Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Credits {
    #[serde(serialize_with = "shown")]
    pub total: f64,
    #[serde(serialize_with = "shown")]
    pub used: f64,
    #[serde(serialize_with = "shown")]
    pub remaining: f64,
}

#[derive(Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Status {
    pub at: i64,
    pub label: Option<String>,
    pub is_free_tier: bool,
    #[serde(serialize_with = "maybe_shown")]
    pub limit: Option<f64>,
    #[serde(serialize_with = "maybe_shown")]
    pub limit_remaining: Option<f64>,
    pub limit_reset: Option<String>,
    #[serde(serialize_with = "shown")]
    pub usage: f64,
    #[serde(serialize_with = "shown")]
    pub usage_daily: f64,
    #[serde(serialize_with = "shown")]
    pub usage_weekly: f64,
    #[serde(serialize_with = "shown")]
    pub usage_monthly: f64,
    pub credits: Option<Credits>,
}

#[derive(Debug)]
pub struct Call {
    pub url: &'static str,
    pub authorization: String,
    pub timeout: Duration,
}

pub struct Reply {
    pub status: u16,
    pub text: String,
}

pub fn get(call: &Call) -> io::Result<Reply> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .timeout_global(Some(call.timeout))
        .build()
        .into();
    let mut response = agent
        .get(call.url)
        .header("authorization", &call.authorization)
        .call()
        .map_err(ureq::Error::into_io)?;
    let status = response.status().as_u16();
    let text = response
        .body_mut()
        .read_to_string()
        .map_err(ureq::Error::into_io)?;
    Ok(Reply { status, text })
}

impl Reply {
    fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }

    fn body(&self) -> Option<Value> {
        parse(&self.text).ok().flatten()
    }
}

fn data(body: &Value) -> &Value {
    body.get("data")
        .filter(|data| truthy(Some(data)))
        .unwrap_or(body)
}

fn credits(reply: &Reply) -> Option<Credits> {
    let body = reply.body().filter(|_| reply.ok())?;
    let data = data(&body);
    number_or_none(data.get("total_credits"))?;
    let total = number(data.get("total_credits")).unwrap_or(0.0);
    let used = number(data.get("total_usage")).unwrap_or(0.0);
    Some(Credits {
        total,
        used,
        remaining: total - used,
    })
}

pub fn fetch_status(
    key: &str,
    now: i64,
    get: impl Fn(Call) -> io::Result<Reply> + Sync,
) -> Result<Status, Error> {
    if key.is_empty() {
        return Err(Error::NoKey);
    }
    let call = |url| {
        get(Call {
            url,
            authorization: format!("Bearer {key}"),
            timeout: TIMEOUT,
        })
    };
    let (main, extra) = thread::scope(|scope| {
        let extra = scope.spawn(|| call(CREDITS_URL));
        (call(KEY_URL), extra.join().ok().and_then(Result::ok))
    });
    let main = main.map_err(Error::Transport)?;
    let body = main.body();
    if !main.ok() {
        if matches!(main.status, 401 | 403) {
            return Err(Error::Rejected);
        }
        let message = body
            .as_ref()
            .and_then(|body| body.get("error")?.get("message"))
            .filter(|message| truthy(Some(message)));
        return Err(Error::Refused(message.map_or_else(
            || format!("OpenRouter returned HTTP {}.", main.status),
            written,
        )));
    }
    let d = body
        .as_ref()
        .map(data)
        .filter(|d| d.is_object() || d.is_array())
        .ok_or(Error::Unexpected)?;
    let words = |name| d.get(name).and_then(Value::as_str);
    let amount = |name| number(d.get(name)).unwrap_or(0.0);
    Ok(Status {
        at: now,
        label: words("label")
            .map(text::trim)
            .filter(|label| !label.is_empty())
            .map(str::to_owned),
        is_free_tier: truthy(d.get("is_free_tier")),
        limit: number_or_none(d.get("limit")),
        limit_remaining: number_or_none(d.get("limit_remaining")),
        limit_reset: words("limit_reset")
            .filter(|reset| !reset.is_empty())
            .map(str::to_owned),
        usage: amount("usage"),
        usage_daily: amount("usage_daily"),
        usage_weekly: amount("usage_weekly"),
        usage_monthly: amount("usage_monthly"),
        credits: extra.as_ref().and_then(credits),
    })
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Custom,
    Key,
    Credits,
    None,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    #[serde(serialize_with = "maybe_shown")]
    pub cap: Option<f64>,
    #[serde(serialize_with = "shown")]
    pub spent: f64,
    #[serde(serialize_with = "maybe_shown")]
    pub remaining: Option<f64>,
    #[serde(serialize_with = "maybe_shown")]
    pub pct_used: Option<f64>,
    #[serde(serialize_with = "maybe_shown")]
    pub pct_left: Option<f64>,
    pub over: bool,
    pub low: bool,
    pub source: Source,
    pub label: String,
}

#[must_use]
pub fn summarize(status: &Status, budget: Option<&Budget>) -> Summary {
    let period = budget.map_or_default(|budget| budget.period);
    let custom = budget
        .and_then(|budget| budget.amount)
        .filter(|amount| *amount > 0.0);
    let (cap, spent, remaining, source, label) = if let Some(cap) = custom {
        let (spent, label) = match period {
            Period::Daily => (status.usage_daily, "Daily budget"),
            Period::Weekly => (status.usage_weekly, "Weekly budget"),
            Period::Monthly => (status.usage_monthly, "Monthly budget"),
            Period::Total => (status.usage, "Total budget"),
        };
        let left = Some(cap - spent);
        (Some(cap), spent, left, Source::Custom, label.to_owned())
    } else if let Some(cap) = status.limit.filter(|limit| *limit > 0.0) {
        let remaining = status.limit_remaining.unwrap_or(cap - status.usage);
        let label = status
            .limit_reset
            .as_ref()
            .filter(|reset| !reset.is_empty())
            .map_or_else(
                || "Key limit".into(),
                |reset| format!("Key limit · {reset}"),
            );
        let spent = (cap - remaining).max(0.0);
        (Some(cap), spent, Some(remaining), Source::Key, label)
    } else if let Some(credits) = status.credits.as_ref().filter(|c| c.total > 0.0) {
        (
            Some(credits.total),
            credits.used,
            Some(credits.remaining),
            Source::Credits,
            "Account credits".into(),
        )
    } else {
        let label = "Monthly spend".into();
        (None, status.usage_monthly, None, Source::None, label)
    };
    let share = |part: f64| {
        cap.filter(|cap| *cap > 0.0)
            .map(|cap| rounded((part / cap * 100.0).clamp(0.0, 100.0) * 10.0) / 10.0)
    };
    let pct_left = share(remaining.unwrap_or(0.0));
    let over = cap.is_some() && remaining.is_some_and(|remaining| remaining <= 0.0);
    Summary {
        cap,
        spent,
        remaining,
        pct_used: share(spent),
        pct_left,
        over,
        low: cap.is_some() && (over || pct_left.is_none_or(|left| left <= 20.0)),
        source,
        label,
    }
}
