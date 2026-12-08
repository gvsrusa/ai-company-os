//! Five-field cron (`minute hour day-of-month month day-of-week`) over local wall-clock minutes.
//!
//! Each field is `*`, a number, a range `a-b`, a step `*/n` or `a-b/n`, or a comma list of those.
//! Day-of-week is 0–7 (0 and 7 are Sunday). As in Vixie cron, when both day fields are
//! restricted a day matches if either does. Names (`MON`, `JAN`) and `@` macros are not accepted,
//! so a schedule reads the same everywhere it is shown.
use chrono::{Datelike, Duration, NaiveDate, NaiveDateTime, NaiveTime, Timelike};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::resources::routines) struct Cron {
    minutes: u64,
    hours: u32,
    days: u32,
    months: u16,
    weekdays: u8,
    days_any: bool,
    weekdays_any: bool,
}

/// One field's allowed values as a bitset, or why it is not valid.
fn field(text: &str, min: u32, max: u32, name: &str) -> Result<(u64, bool), String> {
    let mut bits = 0u64;
    let any = text == "*";
    for part in text.split(',') {
        let (range, step) = match part.split_once('/') {
            Some((r, s)) => {
                let step: u32 = s
                    .parse()
                    .ok()
                    .filter(|n| (1..=max.max(1)).contains(n) && s.len() <= 2)
                    .ok_or_else(|| format!("{name}: step {s:?} is not a number from 1 to {max}"))?;
                (r, step)
            }
            None => (part, 1),
        };
        let num = |s: &str| -> Result<u32, String> {
            s.parse::<u32>()
                .ok()
                .filter(|n| (min..=max).contains(n) && !s.is_empty() && s.len() <= 2)
                .ok_or_else(|| format!("{name}: {s:?} is not a number from {min} to {max}"))
        };
        let (lo, hi) = if range == "*" {
            (min, max)
        } else if let Some((a, b)) = range.split_once('-') {
            let (a, b) = (num(a)?, num(b)?);
            if a > b {
                return Err(format!("{name}: the range {range} runs backwards"));
            }
            (a, b)
        } else {
            let a = num(range)?;
            if step != 1 {
                return Err(format!("{name}: a step needs * or a range, not {range}"));
            }
            (a, a)
        };
        let mut v = lo;
        while v <= hi {
            bits |= 1 << v;
            v += step;
        }
    }
    Ok((bits, any))
}

impl Cron {
    pub(super) fn parse(text: &str) -> Result<Self, String> {
        let parts: Vec<&str> = text.split(' ').collect();
        if parts.len() != 5 || parts.iter().any(|p| p.is_empty()) {
            return Err(
                "Expected five fields separated by single spaces: minute hour day-of-month month day-of-week"
                    .into(),
            );
        }
        let (minutes, _) = field(parts[0], 0, 59, "minute")?;
        let (hours, _) = field(parts[1], 0, 23, "hour")?;
        let (days, days_any) = field(parts[2], 1, 31, "day of month")?;
        let (months, _) = field(parts[3], 1, 12, "month")?;
        let (mut weekdays, weekdays_any) = field(parts[4], 0, 7, "day of week")?;
        if weekdays & (1 << 7) != 0 {
            weekdays = (weekdays | 1) & 0x7f;
        }
        Ok(Self {
            minutes,
            hours: hours as u32,
            days: days as u32,
            months: months as u16,
            weekdays: weekdays as u8,
            days_any,
            weekdays_any,
        })
    }

    fn day_matches(&self, d: NaiveDate) -> bool {
        if self.months & (1 << d.month()) == 0 {
            return false;
        }
        let dom = self.days & (1 << d.day()) != 0;
        let dow = self.weekdays & (1 << d.weekday().num_days_from_sunday()) != 0;
        match (self.days_any, self.weekdays_any) {
            (true, true) => true,
            (false, true) => dom,
            (true, false) => dow,
            (false, false) => dom || dow,
        }
    }

    /// Local wall-clock minutes the schedule names, strictly after `from`, in order, until `limit`
    /// are found or `days` calendar days were searched.
    pub(super) fn after(&self, from: NaiveDateTime, limit: usize, days: i64) -> Vec<NaiveDateTime> {
        let mut out = vec![];
        let mut day = from.date();
        let last = from.date() + Duration::days(days);
        while day <= last && out.len() < limit {
            if self.day_matches(day) {
                for h in (0..24).filter(|h| self.hours & (1 << h) != 0) {
                    for m in (0..60).filter(|m| self.minutes & (1u64 << m) != 0) {
                        let t = day.and_time(NaiveTime::from_hms_opt(h, m, 0).unwrap_or_default());
                        if t > from {
                            out.push(t);
                            if out.len() == limit {
                                return out;
                            }
                        }
                    }
                }
            }
            day += Duration::days(1);
        }
        out
    }
}

/// The wall minute of a local timestamp (seconds dropped).
pub(super) fn minute(t: NaiveDateTime) -> NaiveDateTime {
    t.with_second(0)
        .and_then(|t| t.with_nanosecond(0))
        .unwrap_or(t)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(s: &str) -> NaiveDateTime {
        NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M").unwrap()
    }
    fn fmt(v: &[NaiveDateTime]) -> Vec<String> {
        v.iter()
            .map(|t| t.format("%Y-%m-%dT%H:%M").to_string())
            .collect()
    }

    #[test]
    fn parses_the_five_fields_strictly() {
        assert!(Cron::parse("30 7 * * 1-5").is_ok());
        assert!(Cron::parse("*/15 * * * *").is_ok());
        assert!(Cron::parse("0 9,17 1-15/2 1,6 0,7").is_ok());
        for bad in [
            "",
            "* * * *",
            "* * * * * *",
            "60 * * * *",
            "* 24 * * *",
            "* * 0 * *",
            "* * * 13 *",
            "* * * * 8",
            "5-1 * * * *",
            "5/2 * * * *",
            "*/0 * * * *",
            "MON * * * *",
            "@daily",
            "*  * * * *",
            "-1 * * * *",
        ] {
            assert!(Cron::parse(bad).is_err(), "{bad:?} accepted");
        }
    }

    #[test]
    fn enumerates_weekday_mornings() {
        let c = Cron::parse("30 7 * * 1-5").unwrap();
        // 2027-03-12 is a Friday.
        let got = c.after(at("2027-03-12T07:30"), 3, 30);
        assert_eq!(
            fmt(&got),
            ["2027-03-15T07:30", "2027-03-16T07:30", "2027-03-17T07:30"]
        );
    }

    #[test]
    fn sunday_is_zero_or_seven_and_restricted_days_or_together() {
        let a = Cron::parse("0 12 * * 0").unwrap();
        let b = Cron::parse("0 12 * * 7").unwrap();
        assert_eq!(a, b);
        // The 1st of the month or any Monday.
        let c = Cron::parse("0 0 1 * 1").unwrap();
        let got = c.after(at("2027-02-27T00:00"), 3, 30);
        assert_eq!(
            fmt(&got),
            ["2027-03-01T00:00", "2027-03-08T00:00", "2027-03-15T00:00"]
        );
    }

    #[test]
    fn steps_and_a_schedule_that_never_occurs() {
        let c = Cron::parse("*/20 9 * * *").unwrap();
        assert_eq!(
            fmt(&c.after(at("2027-01-01T09:00"), 3, 2)),
            ["2027-01-01T09:20", "2027-01-01T09:40", "2027-01-02T09:00"]
        );
        let never = Cron::parse("0 0 30 2 *").unwrap();
        assert!(never.after(at("2027-01-01T00:00"), 1, 800).is_empty());
    }
}
