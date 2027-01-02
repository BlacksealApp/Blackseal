use std::collections::{BTreeMap, HashMap};

use serde::Serialize;

use super::{Provider, Row, key};

#[derive(Default)]
pub(crate) struct Sessions(HashMap<u64, Session>);

struct Session {
    agent: String,
    model: String,
    router: bool,
}

impl Sessions {
    pub(crate) fn link(&mut self, session: &str, agent: &str, model: &str, router: bool) {
        if !session.is_empty() {
            self.0.insert(
                key(session),
                Session {
                    agent: agent.into(),
                    model: model.into(),
                    router,
                },
            );
        }
    }
}

#[derive(Default, Debug, PartialEq, Serialize)]
pub struct Estimate {
    usd: f64,
    input: f64,
    reads: f64,
    writes: f64,
    output: f64,
    priced: u64,
    missing: u64,
    inferred: u64,
    tokens: u64,
}

#[derive(Default, Debug, PartialEq, Serialize)]
pub struct Costs {
    providers: BTreeMap<String, Vec<Estimate>>,
    agents: BTreeMap<String, Vec<Estimate>>,
    models: BTreeMap<String, BTreeMap<String, Vec<Estimate>>>,
}

impl Costs {
    pub(super) fn record(
        &mut self,
        day: usize,
        provider: Provider,
        row: &Row,
        sessions: &Sessions,
        file: u64,
    ) -> bool {
        let linked = sessions.0.get(if row.session == 0 {
            &file
        } else {
            &row.session
        });
        let router = linked.is_some_and(|s| s.router);
        let name = if router {
            "openrouter"
        } else {
            provider.name()
        };
        let tokens = provider.total(row);
        if tokens == 0 {
            return router;
        }
        let inferred = row.model.is_empty() && provider == Provider::Gemini;
        let model = if inferred {
            linked.map_or("", |s| s.model.as_str())
        } else {
            &row.model
        };
        let proxy = linked.is_none()
            && provider == Provider::Claude
            && model == "deepseek/deepseek-v4.1-flash";
        let amount = price(if proxy { "openrouter" } else { name }, model, row);
        let add = |days: &mut Vec<Estimate>| {
            if days.len() <= day {
                days.resize_with(day + 1, Estimate::default);
            }
            if let Some(entry) = days.get_mut(day) {
                entry.tokens = entry.tokens.saturating_add(tokens);
                if let Some([input, reads, writes, output]) = amount {
                    entry.input += input;
                    entry.reads += reads;
                    entry.writes += writes;
                    entry.output += output;
                    entry.usd += input + reads + writes + output;
                    entry.priced += 1;
                    entry.inferred += u64::from(inferred || router || proxy);
                } else {
                    entry.missing += 1;
                }
            }
        };
        add(self.providers.entry(name.into()).or_default());
        let models = self.models.entry(name.into()).or_default();
        add(models.entry(model.into()).or_default());
        if let Some(s) = linked {
            add(self.agents.entry(s.agent.clone()).or_default());
        }
        router
    }
}

fn price(provider: &str, model: &str, row: &Row) -> Option<[f64; 4]> {
    let count = |n| u32::try_from(n).ok().map(f64::from);
    let input = count(row.input)?;
    let reads = count(row.reads)?;
    let writes = count(row.writes)?;
    let hour = count(row.hour.min(row.writes))?;
    let output = count(row.output)?;
    let cost = match provider {
        "claude" => {
            let (base, read) = match model {
                "claude-opus-5-6" | "claude-opus-5-5" => (4., 0.2),
                "claude-sonnet-5-6" | "claude-sonnet-5-5" => (2., 0.1),
                "claude-haiku-5-5" if input + reads + writes > 100_000. => (0.5, 0.05),
                "claude-haiku-5-5" => (0.1, 0.01),
                "claude-opus-4-8" => (5., 0.5),
                _ => return None,
            };
            [
                base * input,
                read * reads,
                base * ((writes - hour) * 1.25 + hour * 2.),
                base * output * 5.,
            ]
        }
        "codex" if reads + writes <= input => {
            let base = match model {
                "gpt-6.3-astra" => 8.,
                "gpt-6.1-sol" | "gpt-6.2-sol" => 2.,
                "gpt-6.1-terra" => 1.,
                "gpt-6-luna" => 0.1,
                _ => return None,
            };
            let long = input > 272_000.;
            let prompt = if long { 2. * base } else { base };
            [
                (input - reads - writes) * prompt,
                reads * 0.05 * prompt,
                writes * 1.25 * prompt,
                output * base * if long { 7.5 } else { 5. },
            ]
        }
        "gemini" if reads <= input => {
            let base = match model
                .rsplit_once('-')
                .filter(|(_, level)| matches!(*level, "low" | "medium" | "high" | "xhigh" | "max"))
                .map_or(model, |(name, _)| name)
            {
                "gemini-helium" | "gemini-4-helium" | "gemini-4-hydrogen" => 1.5,
                "gemini-4-carbon" => 4.,
                "gemini-4-neon" => 3.,
                _ => return None,
            };
            [
                (input - reads) * base,
                reads * base * 0.05,
                0.,
                output * base * 5.,
            ]
        }
        "openrouter" if model == "deepseek/deepseek-v4.1-flash" => [
            input * 0.02147,
            reads * 0.02147,
            writes * 0.02147,
            output * 0.5991,
        ],
        _ => return None,
    };
    Some(cost.map(|usd| usd / 1_000_000.))
}

#[cfg(test)]
mod tests {
    use super::{Row, Sessions, price};
    use crate::{
        testing::{Folder, Outcome},
        usage::{Request, scan_linked},
    };
    use std::{fs, io::Write};

    #[test]
    fn standard_prices_follow_request_boundaries() {
        let mut row = Row {
            input: 272_000,
            reads: 270_000,
            writes: 1000,
            output: 100,
            ..Row::default()
        };
        let check = |amount: Option<[f64; 4]>, expected: f64| {
            assert!(amount.is_some_and(|n| (n.iter().sum::<f64>() - expected).abs() < 1e-10));
        };
        check(price("codex", "gpt-6.3-astra", &row), 0.13);
        row.input += 1;
        check(price("codex", "gpt-6.3-astra", &row), 0.258_016);
        check(price("gemini", "gemini-4-neon-high", &row), 0.048_003);
        row = Row {
            input: 1,
            reads: 99_999,
            ..Row::default()
        };
        check(price("claude", "claude-haiku-5-5", &row), 0.001_000_09);
        row.writes = 1;
        check(price("claude", "claude-haiku-5-5", &row), 0.005_001_075);
        assert!(price("codex", "codex-auto-review", &row).is_none());
    }

    #[test]
    fn gemini_rates_cover_known_efforts_and_reject_unknown_variants() {
        let row = Row {
            input: 2_000_000,
            reads: 1_000_000,
            output: 1_000_000,
            ..Row::default()
        };
        for (model, rate) in [
            ("gemini-4-carbon-medium", 4.),
            ("gemini-4-hydrogen", 1.5),
            ("gemini-4-hydrogen-xhigh", 1.5),
            ("gemini-helium-xhigh", 1.5),
            ("gemini-4-neon-max", 3.),
        ] {
            assert_eq!(
                price("gemini", model, &row),
                Some([rate, rate / 20., 0., rate * 5.])
            );
        }
        for model in ["gemini-4-neon-b", "gemini-4-hydrogen-trial", ""] {
            assert!(price("gemini", model, &row).is_none());
        }
    }

    #[test]
    fn costs_link_sessions_keep_fullest_usage_and_resume_cached_models() -> Outcome {
        let temp = Folder::new()?;
        let request = Request {
            start: 0,
            end: u64::MAX,
            claude: temp.file("claude"),
            codex: temp.file("x.jsonl"),
            gemini: vec![temp.file("g.jsonl")],
            cache: temp.file("cache"),
        };
        fs::create_dir(&request.claude)?;
        let message = |output| {
            format!(
                r#"{{"timestamp":"2026-12-10T12:00:00Z","type":"assistant","message":{{"model":"claude-opus-5-6","id":"a","usage":{{"input_tokens":10,"cache_read_input_tokens":100,"cache_creation_input_tokens":50,"cache_creation":{{"ephemeral_1h_input_tokens":30}},"output_tokens":{output}}}}}}}"#
            )
        };
        let file = request.claude.join("c.jsonl");
        fs::write(&file, format!("{}\n", message(1)))?;
        fs::write(
            request.claude.join("r.jsonl"),
            r#"{"timestamp":"2026-12-10T12:00:00Z","type":"assistant","message":{"model":"deepseek/deepseek-v4.1-flash","id":"b","usage":{"input_tokens":10000}}}"#,
        )?;
        fs::write(
            &request.codex,
            "{\"type\":\"turn_context\",\"payload\":{\"model\":\"gpt-6.1-sol\"}}\n",
        )?;
        fs::write(
            temp.file("g.jsonl"),
            r#"{"timestamp":"2026-12-10T12:00:00Z","provider":"gemini","id":"agy:g:1","input":100,"cached":20,"output":10}
{"timestamp":"2026-12-10T12:00:00Z","provider":"gemini","id":"agy:unknown:1","input":100}"#,
        )?;
        let mut links = Sessions::default();
        links.link("c", "one", "", false);
        links.link("g", "two", "gemini-helium-high", false);
        links.link("r", "three", "", true);
        let read = || scan_linked(&request, &links, |_| Some(2));
        let first = read();
        assert_eq!(first.router.len(), 1);
        let mut claude = fs::OpenOptions::new().append(true).open(file)?;
        writeln!(claude, "{}\n{}", message(5), message(3))?;
        let mut codex = fs::OpenOptions::new().append(true).open(&request.codex)?;
        let event = r#"{"timestamp":"2026-12-10T12:00:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":100},"last_token_usage":{"input_tokens":100,"cached_input_tokens":40,"output_tokens":2}}}}"#;
        writeln!(codex, "{event}\n{event}")?;
        let costs = read().costs;
        assert_eq!(costs, read().costs);
        for (name, usd) in [
            ("claude", 0.0005),
            ("openrouter", 0.000_214_7),
            ("codex", 0.000_144),
            ("gemini", 0.000_196_5),
        ] {
            let value = costs
                .providers
                .get(name)
                .and_then(|v| v.get(2))
                .ok_or("missing price")?;
            assert!((value.usd - usd).abs() < 1e-10, "{name} {value:?}");
            assert_eq!(value.priced, 1);
            assert_eq!(value.missing, u64::from(name == "gemini"));
        }
        let models = costs.models.get("claude").ok_or("missing models")?;
        assert_eq!(models.get("claude-opus-5-6"), costs.providers.get("claude"));
        let gemini = costs.models.get("gemini").ok_or("missing Gemini")?;
        assert_eq!(gemini.len(), 2);
        assert_eq!(
            gemini
                .get("")
                .and_then(|v| v.last())
                .ok_or("missing unpriced")?
                .missing,
            1
        );
        assert_eq!(costs.agents.get("one"), costs.providers.get("claude"));
        assert_eq!(
            costs
                .agents
                .get("two")
                .and_then(|v| v.last())
                .ok_or("missing agent")?
                .inferred,
            1
        );
        Ok(())
    }
}
