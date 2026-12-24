"""Safe, durable explanations for whole-import interruption (not player retries)."""

STOP_MESSAGES = {
    "stalled": (
        "Aborted by watchdog — import stalled with no progress for 30 minutes. "
        "Saved progress is preserved; resume the import from Settings."
    ),
    "runtime_budget": (
        "Aborted by watchdog — import reached the 24-hour maximum runtime. "
        "Saved progress is preserved; resume the import from Settings."
    ),
    "process_restart": (
        "Interrupted by process restart — saved progress is preserved; "
        "resume the import from Settings."
    ),
}


def stop_detail(error_message: str | None) -> dict | None:
    """Project only known messages; never expose arbitrary scraper exceptions."""
    for reason, message in STOP_MESSAGES.items():
        if error_message == message:
            return {"reason": reason, "message": message}
    # Old startup cleanup used this wording before reasons were distinguished.
    if error_message == "Interrupted by process restart — re-scrape from Settings":
        return {
            "reason": "process_restart",
            "message": STOP_MESSAGES["process_restart"],
        }
    return None
