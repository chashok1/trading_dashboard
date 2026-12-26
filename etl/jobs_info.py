"""Plain-English detail for each job, shown in the Jobs screen's details window.

One entry per key in jobs_catalog.JOBS (tests/test_jobs.py checks that none is missing):
does = what happens, uses = where the information comes from, shows = where you see the result,
missed = what you lose if it does not run, fix = what to do about it.
"""

_LOAD = "Open the File Monitor screen to see the file and its error, then reload it there."
_SCHED = "Check the scheduler is running (File Monitor screen). It catches up by itself where it can."
_NIGHT = "It runs again the next night. If it keeps failing, open the run below and pass on the error text."


def _i(does, uses, shows, missed, fix):
    return {"does": does, "uses": uses, "shows": shows, "missed": missed, "fix": fix}


INFO = {
    "file_watcher": _i(
        ["Watches every source folder listed for loading.", "Loads each new or changed file once, as soon as it stops being written.",
         "Picks up files that arrived while it was off, when it next starts."],
        "Your TOS, Schwab, Fidelity and Hedgeye files.", "Every screen; File Monitor lists each load.",
        "New files are not loaded and the screens stay on older data.", _LOAD),
    "recalc": _i(
        ["Waits for a batch of files to finish loading.", "Recalculates the screens once for the whole batch.",
         "Remembers that a recalculation is owed, so a restart does not lose it."],
        "The files just loaded.", "Actionable, Dashboard, Portfolio and the rest.",
        "Loaded data does not show on the screens yet.", "Use Rebuild on the screen, or restart the scheduler."),
    "hedgeye_poll": _i(
        ["Checks the mailbox for new Hedgeye emails.", "Reads the ones it understands into the Hedgeye lists; keeps the rest as notes.",
         "Never processes the same email twice."],
        "Your email inbox.", "Hedgeye panel, lists and alerts.",
        "New Hedgeye calls and alerts arrive late.", "Check the email settings if it fails repeatedly."),
    "watchlists": _i(
        ["Writes watchlist files by tier, by account and by Hedgeye source, in TOS and Yahoo formats."],
        "Your holdings and the Hedgeye lists.", "The watchlist folders on this computer.",
        "Your TOS and Yahoo watchlists fall out of date.", "Load a TOS file again to write them."),
    "yahoo_eod": _i(
        ["Downloads the day's closing price, range and volume for every symbol.", "Saves them as the day's Yahoo file and recalculates.",
         "Runs once per trading day."],
        "Yahoo Finance.", "Prices on every screen.", "Closing prices stay at the last intraday value.",
        "Use the manual Yahoo fetch button, or restart the scheduler."),
    "intraday_quotes": _i(
        ["Refreshes prices only, for all symbols, during market hours.", "Skips itself when prices are already fresh."],
        "Yahoo Finance.", "Price and change columns.", "Prices during the day can be older.", "Use Fetch now on the screen."),
    "ext_quotes": _i(
        ["Gets pre-market and after-hours prices.", "Before the open it also gets index futures and refreshes the Risk Dial.",
         "Display only: never changes a recommendation."],
        "Yahoo Finance.", "Pre-market and after-hours price chips.", "Outside-hours prices are missing.", _SCHED),
    "quote_history": _i(
        ["Saves daily closing prices for the currency comparison.", "Recalculates how each asset moves against the US Dollar."],
        "Yahoo Finance.", "US Dollar correlation panel.", "The correlation panel lags; missed days are filled next run.", _SCHED),
    "market_volume": _i(
        ["Gets total NYSE and Nasdaq volume, three times a day because the figure settles late."],
        "Yahoo Finance.", "Market volume line in the Today panel.", "That line shows an older figure.", _SCHED),
    "risk_feeds": _i(
        ["Checks hourly that the VIX closes are current and fetches any missing.", "Refreshes the dates of economic releases once a day."],
        "Yahoo Finance and FRED.", "Risk Dial, calendar panel.", "The Risk Dial may use an older VIX reading.", _SCHED),
    "ex_dividends": _i(
        ["Saves ex-dividend dates from Yahoo for the symbols you hold or watch."],
        "Yahoo Finance.", "Ex-div warning on the Actionable screen.", "A new dividend date may be missing or only estimated.", _SCHED),
    "perf_base": _i(
        ["Saves the last close before the current month, quarter and year."],
        "Yahoo Finance.", "MTD, QTD and YTD columns on the market rail.", "Those columns measure from an old start.", _SCHED),
    "market_calendar": _i(
        ["Reads the NYSE page of holidays and early closes.", "Only adds dates; never changes or removes saved ones.",
         "A problem shows on the status bar."],
        "The NYSE website.", "Every schedule on this screen.", "Next years' dates are not added.",
        "Add the dates by hand, or check the NYSE page."),
    "watch_check": _i(
        ["Looks at every active watch once a minute.", "Marks the ones whose condition is now met.",
         "Closes watches you have acted on or that have expired."],
        "Latest prices and lines.", "Bell on the Actionable screen, Watching tile, banner.",
        "You are not told when a watch condition is met.", _SCHED),
    "watch_email": _i(
        ["Sends one email for the watches that just fired.", "At most once a day for each watch.",
         "Plain reminders wait for the daily summary."],
        "Fired watches.", "Your alert email address.", "Alerts reach you only on screen.", "Check the email settings."),
    "watch_digest": _i(
        ["Sends one summary of fired watches that have not been emailed or reviewed."],
        "Fired watches.", "Your alert email address.", "Plain reminders are not emailed.", "Check the email settings."),
    "morning_brief": _i(
        ["Sends a short brief before the open: events, risk warnings, sells, buys and new ideas."],
        "The same data the screens show (the app must be running).", "Your alert email address.",
        "No morning email.", "Make sure the app is running before the send time."),
    "morning_record": _i(
        ["Saves what the 'How careful' box and Risk Dial showed that morning, once and never changed.",
         "After the close, adds what the market actually did."],
        "The morning market report and closing prices.", "Used to judge later whether the warnings were right.",
        "That day cannot be judged later.", _SCHED),
    "nightly": _i(
        ["Runs the steps listed under it, one after another.", "A failed step does not stop the others.",
         "Runs early when the day's files are all in, otherwise at the nightly hour; catches up if the computer was off."],
        "Everything loaded that day.", "Statistics across the screens and the evening email.",
        "Statistics and the evening email fall behind.", _NIGHT),
    "nightly.outcomes": _i(["Compares your logged actions with what prices did afterwards."], "Your action log and prices.",
                           "Performance screen.", "Your track record lags.", _NIGHT),
    "nightly.risk_ranges": _i(["Builds the day's risk ranges on trading days."], "Saved prices and Hedgeye ranges.",
                              "Range bars and columns.", "Ranges are a day old.", _NIGHT),
    "nightly.stale_heal": _i(["Finds days calculated before their data arrived and recalculates them."], "Load history.",
                             "All screens.", "Some past days can show old results.", _NIGHT),
    "nightly.rule_outcomes": _i(["Fills in days that were never calculated.", "Updates how each rule's signals turned out."],
                                "Rule signals and later prices.", "Rule edge figures and sort order.",
                                "Rule edge figures go stale.", _NIGHT),
    "nightly.source_edge": _i(["Marks sources whose buys have lost money.", "Ranks the sources by past results."],
                              "Rule results.", "Weak source tag.", "The tag and ranking do not update.", _NIGHT),
    "nightly.factor_outcomes": _i(["Records which factors (RSI, volume, sector and so on) came before gains or losses."],
                                  "Daily factors and later prices.", "Factor scorecard.", "The scorecard lags.", _NIGHT),
    "nightly.trade_scores": _i(["Scores your past trades once 20 days have passed."], "Changes in your positions.",
                               "Performance screen.", "Recent trades stay unscored.", _NIGHT),
    "nightly.volume_curve": _i(["Recalculates how much of a day's volume is usually done by each time."], "Past volume.",
                               "Projected volume during the day.", "Projections use an older pattern.", _NIGHT),
    "nightly.win_rates": _i(["Works out how often each technical signal was followed by a rise or fall."], "Price history.",
                            "Win percentages in the Action popup.", "Percentages lag.", _NIGHT),
    "nightly.market_read": _i(["Refreshes theme and sector breadth and checks the scorecards still work."], "Hedgeye lists.",
                              "Theme grid and sector rows.", "Breadth could be out of date.", _NIGHT),
    "nightly.macro_feed": _i(["Downloads rates, inflation, jobs and credit series."], "FRED (needs its free key).",
                             "Economic panels and Risk Dial.", "Economic figures go stale.",
                             "Check the FRED key if it keeps failing."),
    "nightly.vix_closes": _i(["Saves the daily closes of the VIX family."], "Yahoo Finance.", "Risk Dial.",
                             "Short-term volatility gauges go stale.", _NIGHT),
    "nightly.health_check": _i(["Looks for statistics that have not updated and raises a warning."], "Saved results.",
                               "Status bar warnings.", "Stale figures can go unnoticed.", _NIGHT),
    "nightly.daily_brief": _i(["Sends the evening brief: market, what is coming, every holding and new buys.",
                               "Trading days only, after the day's TOS file is in."],
                              "The same data the screens show (the app must be running).", "Your alert email address.",
                              "No evening email.", "Check the app is running and the email settings."),
    "cleanup_reminders": _i(["Raises a reminder for symbols to add to TOS watchlists (daily) or remove (monthly)."],
                            "The watchlist files.", "Status bar warnings.", "You are not reminded.", _SCHED),
    "app_stale_heal": _i(["When the app starts, recalculates days that are out of date."], "Load history.", "All screens.",
                         "Some days can show old results.", "Restart the app."),
    "app_scorecards": _i(["Calculates the slow scorecards in the background every few minutes."], "Saved results.",
                         "Actionable and Rules open faster.", "Those screens open slowly.", "Restart the app."),
    "app_yahoo_backup": _i(["Runs the end-of-day Yahoo load if the scheduler has not done it."], "Yahoo Finance.",
                           "Prices on every screen.", "No safety net if the scheduler misses the load.", "Restart the app."),
}
