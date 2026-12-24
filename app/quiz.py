"""Quiz logic: questions, personality scoring, archetype matching, encode/decode.

The personality model uses 4 axes, each ranging roughly -3..+3 (X is 0..10):
  A — Aggro (+) vs Control (-)
  C — Combo (+) vs Linear (-)
  R — Risk / variance (+) vs Consistency (-)
  X — Complexity (0 simple, 10 complex)

Each quiz answer contributes deltas to these axes. After all 10 questions we
clamp the totals, pick the closest personality archetype, and rank meta decks
by similarity to the player's vector.
"""
from __future__ import annotations

import math
from itertools import product
from typing import Optional

# ---------- 1. Questions ----------
# Each question has up to 4 options. Each option carries:
#   text, emoji, and a "v" delta dict for (a, c, r, x).
QUESTIONS: list[dict] = [
    {
        "id": 1,
        "prompt": "It's Mario Kart with friends. What's your style?",
        "subtitle": "How do you like to compete?",
        "options": [
            {"text": "Floor it from start to finish",         "emoji": "🏎️", "v": {"a": +2, "c": 0,  "r": +1, "x": -1}},
            {"text": "Drift like a pro for perfect lines",    "emoji": "💨", "v": {"a": +1, "c": +1, "r": 0,  "x": +1}},
            {"text": "Blue-shell the leader at the last lap", "emoji": "🐢", "v": {"a": -1, "c": +2, "r": +2, "x": +1}},
            {"text": "Hunt for sneaky shortcuts",             "emoji": "🗺️", "v": {"a": 0,  "c": +2, "r": +1, "x": +2}},
        ],
    },
    {
        "id": 2,
        "prompt": "In Minecraft you'd rather…",
        "subtitle": "Pick your sandbox vibe.",
        "options": [
            {"text": "Build a giant castle",                 "emoji": "🏰", "v": {"a": -1, "c": +1, "r": -1, "x": +2}},
            {"text": "Hunt the Ender Dragon",                "emoji": "🐉", "v": {"a": +2, "c": 0,  "r": +1, "x": 0}},
            {"text": "Wire up a redstone trap",              "emoji": "🔴", "v": {"a": -1, "c": +3, "r": 0,  "x": +3}},
            {"text": "Speedrun the whole game",              "emoji": "⏱️", "v": {"a": +2, "c": +1, "r": +2, "x": +1}},
        ],
    },
    {
        "id": 3,
        "prompt": "A friend says \"deal?\" in a board game. You…",
        "subtitle": "Your social game face.",
        "options": [
            {"text": "Smile and break it next turn",         "emoji": "😈", "v": {"a": +1, "c": +2, "r": +2, "x": +1}},
            {"text": "Make the deal — promises matter",      "emoji": "🤝", "v": {"a": -1, "c": 0,  "r": -2, "x": 0}},
            {"text": "Counter-offer something better",       "emoji": "🧐", "v": {"a": 0,  "c": +1, "r": 0,  "x": +2}},
            {"text": "Politely decline and quietly win",     "emoji": "🤫", "v": {"a": -1, "c": +1, "r": -1, "x": +2}},
        ],
    },
    {
        "id": 4,
        "prompt": "Pick your battle plan.",
        "subtitle": "How do you want to win the game?",
        "options": [
            {"text": "Hit hard, hit fast, hit again",        "emoji": "💥", "v": {"a": +3, "c": -1, "r": 0,  "x": -1}},
            {"text": "Set up one perfect huge KO",           "emoji": "🎯", "v": {"a": +1, "c": +2, "r": -1, "x": +2}},
            {"text": "Run them out of resources",            "emoji": "🃏", "v": {"a": -3, "c": +2, "r": 0,  "x": +2}},
            {"text": "Lock them down so they can't play",    "emoji": "🔒", "v": {"a": -2, "c": +1, "r": 0,  "x": +1}},
        ],
    },
    {
        "id": 5,
        "prompt": "Pick a Pokémon vibe.",
        "subtitle": "Just a feeling — go with your gut.",
        "options": [
            {"text": "Fiery & bold",                         "emoji": "🔥", "v": {"a": +2, "c": 0,  "r": +1, "x": 0}, "type": "Fire"},
            {"text": "Calm & flowing",                       "emoji": "💧", "v": {"a": -1, "c": +1, "r": -1, "x": +1}, "type": "Water"},
            {"text": "Mythical & mysterious",                "emoji": "🐉", "v": {"a": +1, "c": +1, "r": +1, "x": +2}, "type": "Dragon"},
            {"text": "Sneaky & clever",                      "emoji": "🌑", "v": {"a": 0,  "c": +2, "r": 0,  "x": +2}, "type": "Dark"},
        ],
    },
    {
        "id": 6,
        "prompt": "Coin flips in a game — friend or foe?",
        "subtitle": "How spicy do you like your luck?",
        "options": [
            {"text": "I LOVE the rush of a flip",            "emoji": "🎰", "v": {"a": +1, "c": +1, "r": +3, "x": 0}},
            {"text": "Flips are fine if the upside is huge", "emoji": "🪙", "v": {"a": +1, "c": +1, "r": +1, "x": +1}},
            {"text": "Only if I really have to",             "emoji": "😬", "v": {"a": 0,  "c": 0,  "r": -1, "x": 0}},
            {"text": "No way — give me a sure thing",        "emoji": "🛡️", "v": {"a": 0,  "c": -1, "r": -3, "x": 0}},
        ],
    },
    {
        "id": 7,
        "prompt": "Your dream turn length is…",
        "subtitle": "How busy do you want each turn to feel?",
        "options": [
            {"text": "Lightning fast — let's go!",           "emoji": "⚡", "v": {"a": +2, "c": -1, "r": +1, "x": -2}},
            {"text": "A few cool plays per turn",            "emoji": "🎮", "v": {"a": +1, "c": 0,  "r": 0,  "x": 0}},
            {"text": "Plan a multi-card combo",              "emoji": "🧠", "v": {"a": 0,  "c": +2, "r": 0,  "x": +2}},
            {"text": "I want to think about EVERYTHING",     "emoji": "♟️", "v": {"a": -1, "c": +1, "r": -1, "x": +3}},
        ],
    },
    {
        "id": 8,
        "prompt": "Game's on the line. You…",
        "subtitle": "What does pressure look like for you?",
        "options": [
            {"text": "Go all-in on a hero play",             "emoji": "🚀", "v": {"a": +2, "c": +1, "r": +2, "x": 0}},
            {"text": "Take a deep breath and think slow",    "emoji": "🧘", "v": {"a": -1, "c": +1, "r": -1, "x": +2}},
            {"text": "Look for the trickiest combo line",    "emoji": "🪄", "v": {"a": 0,  "c": +3, "r": +1, "x": +3}},
            {"text": "Trust the plan and play it safe",      "emoji": "📋", "v": {"a": 0,  "c": -1, "r": -2, "x": 0}},
        ],
    },
    {
        "id": 9,
        "prompt": "Pick your gaming spirit animal.",
        "subtitle": "Which character feels like you?",
        "options": [
            {"text": "Bowser — power & pressure",            "emoji": "🦖", "v": {"a": +3, "c": 0,  "r": 0,  "x": -1}},
            {"text": "Yoshi — friendly all-rounder",         "emoji": "🦕", "v": {"a": 0,  "c": 0,  "r": 0,  "x": 0}},
            {"text": "Princess Peach — clever & resourceful","emoji": "👑", "v": {"a": -1, "c": +2, "r": +1, "x": +2}},
            {"text": "Toad — small, fast, surprising",       "emoji": "🍄", "v": {"a": +2, "c": +1, "r": +1, "x": 0}},
        ],
    },
    {
        "id": 10,
        "prompt": "Your dream snack between matches?",
        "subtitle": "No wrong answers — promise.",
        "options": [
            {"text": "Sour gummies — chaos energy",          "emoji": "🍬", "v": {"a": +1, "c": +1, "r": +2, "x": 0}},
            {"text": "Hot pizza — comfort food",             "emoji": "🍕", "v": {"a": +1, "c": 0,  "r": 0,  "x": 0}},
            {"text": "Popcorn — small steady bites",         "emoji": "🍿", "v": {"a": -1, "c": +1, "r": -1, "x": +1}},
            {"text": "Ice cream sundae — go big",            "emoji": "🍨", "v": {"a": +1, "c": +1, "r": 0,  "x": +1}},
        ],
    },
]

NUM_QUESTIONS = len(QUESTIONS)
MAX_OPTIONS = max(len(q["options"]) for q in QUESTIONS)


# ---------- 2. Personality types ----------
# Each type has an "anchor" point in (a, c, r, x) space. We pick the type
# nearest the player's vector (Euclidean distance with axis weights).
# "deck" is a deck of that style (see its profile below): its art stands for
# the type on the start page.
PERSONALITY_TYPES: list[dict] = [
    {
        "id": "blitzer",
        "deck": "Mega Lucario",
        "name": "The Blitzer",
        "emoji": "⚡",
        "color": "#EF4444",
        "anchor": {"a": +3, "c": -1, "r": +1, "x": 2},
        "blurb": "You play fast and hit hard. Your opponent barely has time to set up before you've already taken the prize.",
        "tagline": "Speed kills.",
    },
    {
        "id": "brawler",
        "deck": "Cynthia's Garchomp",
        "name": "The Brawler",
        "emoji": "💪",
        "color": "#F97316",
        "anchor": {"a": +2, "c": 0, "r": 0, "x": 3},
        "blurb": "You like big-damage Pokémon: KO their stuff before they KO yours.",
        "tagline": "One Pokémon. One job. KO.",
    },
    {
        "id": "mastermind",
        "deck": "Alakazam Dudunsparce",
        "name": "The Mastermind",
        "emoji": "🧠",
        "color": "#8B5CF6",
        "anchor": {"a": -1, "c": +3, "r": +1, "x": 9},
        "blurb": "You see the whole board three turns ahead. Other people play cards — you build sequences.",
        "tagline": "Combos within combos.",
    },
    {
        "id": "engineer",
        "deck": "N's Zoroark",
        "name": "The Engineer",
        "emoji": "⚙️",
        "color": "#0EA5E9",
        "anchor": {"a": 0, "c": +2, "r": 0, "x": 8},
        "blurb": "Setup is your favorite part. Once your engine is online, the rest of the match runs itself.",
        "tagline": "Build the machine. Press the button.",
    },
    {
        "id": "guardian",
        "deck": "Crustle",
        "name": "The Guardian",
        "emoji": "🛡️",
        "color": "#22C55E",
        "anchor": {"a": -2, "c": 0, "r": -2, "x": 5},
        "blurb": "You'd rather not get hit at all. Patient, defensive, and almost impossible to rush.",
        "tagline": "They can't win if they can't attack.",
    },
    {
        "id": "wildcard",
        "deck": "Rocket's Honchkrow",
        "name": "The Wildcard",
        "emoji": "🎲",
        "color": "#EAB308",
        "anchor": {"a": +1, "c": +1, "r": +3, "x": 4},
        "blurb": "Coin flips? Surprise plays? Your favorite kind of game is the one nobody else expected.",
        "tagline": "Chaos is a strategy.",
    },
    {
        "id": "strategist",
        "deck": "Dragapult",
        "name": "The Strategist",
        "emoji": "♟️",
        "color": "#6366F1",
        "anchor": {"a": 0, "c": +1, "r": -1, "x": 6},
        "blurb": "Calm, balanced, and always a step ahead. You play the long game and rarely get rattled.",
        "tagline": "Every turn is a plan.",
    },
]


def _dist(v1: dict, v2: dict) -> float:
    """Weighted Euclidean distance between two trait vectors."""
    weights = {"a": 1.0, "c": 1.0, "r": 0.7, "x": 0.4}
    s = 0.0
    for k, w in weights.items():
        s += w * (v1.get(k, 0) - v2.get(k, 0)) ** 2
    return math.sqrt(s)


def match_personality(vector: dict) -> dict:
    best = min(PERSONALITY_TYPES, key=lambda p: _dist(vector, p["anchor"]))
    return best


# ---------- 3. Archetype profiles ----------
# Curated profiles for the current Prague Regional meta. Each entry maps an
# archetype name (as stored in DB) to its trait vector + a short reason
# template that we'll show on the result page.
ARCHETYPE_PROFILES: dict[str, dict] = {
    "Dragapult":            {"v": {"a": +2, "c": 0,  "r": +1, "x": 5}, "blurb": "Fast Stage-2 attacker that hits the bench and the active for huge damage."},
    "Dragapult Blaziken":   {"v": {"a": +2, "c": +1, "r": 0,  "x": 6}, "blurb": "Energy-acceleration aggro that powers up Dragapult quickly."},
    "Dragapult Dusknoir":   {"v": {"a": -1, "c": +1, "r": 0,  "x": 7}, "blurb": "Disruption-flavored Dragapult that snipes key benched Pokémon."},
    "Alakazam Dudunsparce": {"v": {"a": -2, "c": +3, "r": +1, "x": 9}, "blurb": "Wild combo deck that mills the deck with Dudunsparce's ridiculous attack."},
    "Cynthia's Garchomp":   {"v": {"a": +2, "c": 0,  "r": -1, "x": 5}, "blurb": "Big Stage-2 Dragon that one-shots almost anything once it's set up."},
    "Lucario Hariyama":     {"v": {"a": +2, "c": 0,  "r": -1, "x": 3}, "blurb": "Honest Fighting brawler — show up, hit hard, repeat."},
    "Mega Lucario":         {"v": {"a": +3, "c": 0,  "r": 0,  "x": 3}, "blurb": "Pure aggression. Mega Lucario punches everything."},
    "Rocket's Mewtwo":      {"v": {"a": 0,  "c": +1, "r": 0,  "x": 6}, "blurb": "Tricky Psychic deck with a huge attacker and lots of utility."},
    "Rocket's Honchkrow":   {"v": {"a": 0,  "c": +1, "r": +1, "x": 6}, "blurb": "Dark utility with surprise plays and disruption."},
    "N's Zoroark":          {"v": {"a": -1, "c": +2, "r": +1, "x": 7}, "blurb": "Clever Trainer-supported Zoroark deck full of surprise lines."},
    "Ogerpon Meganium":     {"v": {"a": -1, "c": 0,  "r": -2, "x": 5}, "blurb": "Healing-focused Grass deck that grinds out wins by never dying."},
    "Raging Bolt Ogerpon":  {"v": {"a": +1, "c": 0,  "r": -1, "x": 5}, "blurb": "Big Lightning attacker with a steady, reliable damage curve."},
    "Crustle":              {"v": {"a": -1, "c": +1, "r": -1, "x": 4}, "blurb": "Slow, grindy rock-stall deck that wears the opponent down with chip damage and refuses to die."},
    "Festival Lead":        {"v": {"a": -2, "c": +1, "r": 0,  "x": 6}, "blurb": "Disruption deck that locks the opponent and slowly wins."},
    "Okidogi Barbaracle":   {"v": {"a": +1, "c": 0,  "r": +1, "x": 5}, "blurb": "Toxic chip damage that piles up while you swing for KOs."},
    "Grimmsnarl Froslass":  {"v": {"a": -1, "c": +1, "r": 0,  "x": 6}, "blurb": "Status-condition control that hates seeing opponents play their hand."},
    "Ogerpon Box":          {"v": {"a": 0,  "c": +1, "r": 0,  "x": 6}, "blurb": "Toolbox with answers for everything — pick the right Ogerpon for the matchup."},
}

DEFAULT_PROFILE = {"v": {"a": 0, "c": 0, "r": 0, "x": 5}, "blurb": "A balanced meta deck with solid matchups across the field."}


def _profile_for(archetype: str) -> dict:
    return ARCHETYPE_PROFILES.get(archetype, DEFAULT_PROFILE)


_AXIS_RANGE = {"a": (-6, 6), "c": (-6, 6), "r": (-6, 6), "x": (0, 10)}


def _max_fit_distance() -> float:
    """Longest distance any answer set can be from any deck profile.

    Distance grows towards the edges, so the answer is at a corner of the box
    that `score_answers` clamps to.
    """
    corners = [dict(zip(_AXIS_RANGE, c)) for c in product(*_AXIS_RANGE.values())]
    profiles = [p["v"] for p in ARCHETYPE_PROFILES.values()] + [DEFAULT_PROFILE["v"]]
    return max(_dist(c, v) for c in corners for v in profiles)


_MAX_FIT_DISTANCE = _max_fit_distance()


def recommend_archetypes(vector: dict, available: list[dict], top_k: int = 4) -> list[dict]:
    """Rank `available` archetype-stat dicts by closeness to `vector`.

    `available` items must have at minimum: archetype, usage_share, win_rate,
    player_count. We return them sorted (best first) annotated with `fit` and
    `fit_score` (the same 0..100 number) and `blurb` text.

    The score is absolute: 100 means the deck sits exactly on the player's
    answers, 0 means it is as far away as any answer set can get. It does not
    depend on which other decks are available.
    """
    if not available:
        return []
    scored = []
    for stat in available:
        prof = _profile_for(stat["archetype"])
        d = _dist(vector, prof["v"])
        # The plain list of a family carries the family's name. Say so, or its
        # share looks wrong beside the family page it links to.
        plain = any(o["archetype"].startswith(stat["archetype"] + " ") for o in available)
        scored.append({**stat, "_d": d, "blurb": prof["blurb"], "no_partner": plain})
    for s in scored:
        s["fit"] = s["fit_score"] = round(100 * (1 - s.pop("_d") / _MAX_FIT_DISTANCE), 1)
    scored.sort(key=lambda s: (-s["fit"], -(s.get("win_rate") or 0)))
    return scored[:top_k]


# ---------- 4. Scoring + result ----------
def score_answers(answers: list[int]) -> dict:
    """Take a list of option-indices (one per question) and return a vector.

    Invalid indices are skipped (they contribute 0 to every axis). The route
    layer is responsible for rejecting invalid answers up front so that scoring
    and the encoded share-token agree — see ``api_quiz_submit`` in app.py.
    """
    vec = {"a": 0, "c": 0, "r": 0, "x": 0}
    chosen_types: list[str] = []
    for q, idx in zip(QUESTIONS, answers):
        if idx is None or idx < 0 or idx >= len(q["options"]):
            continue
        opt = q["options"][idx]
        for k, dv in opt["v"].items():
            vec[k] = vec.get(k, 0) + dv
        if "type" in opt:
            chosen_types.append(opt["type"])
    # Clamp axes to the range our anchors / archetype profiles live in
    # (a/c/r ∈ [-6, 6]; x ∈ [0, 10] — see the module docstring).
    for axis, (low, high) in _AXIS_RANGE.items():
        vec[axis] = max(low, min(high, vec[axis]))
    return {"vector": vec, "chosen_types": chosen_types}


# ---------- 5. Encode / decode answers as a short URL token ----------
# Each answer is a digit 0..MAX_OPTIONS-1. We just join them: "3201415263".
# This is short, URL-safe, easy to debug, and stable as long as the option
# order doesn't change. Returns None for any out-of-range value so the caller
# can reject invalid inputs instead of silently clamping (clamping would let
# the encoded token disagree with the scored result).
def encode_answers(answers: list[int]) -> Optional[str]:
    if len(answers) != NUM_QUESTIONS:
        return None
    out = []
    for a in answers:
        if not isinstance(a, int) or a < 0 or a >= MAX_OPTIONS:
            return None
        out.append(str(a))
    return "".join(out)


def decode_answers(token: str) -> Optional[list[int]]:
    if not token or len(token) != NUM_QUESTIONS or not token.isdigit():
        return None
    out = []
    for ch in token:
        n = int(ch)
        if n < 0 or n >= MAX_OPTIONS:
            return None
        out.append(n)
    return out


def collect_answer_summary(answers: list[int]) -> list[dict]:
    """Build a small structure describing each answer for the result page."""
    out = []
    for q, idx in zip(QUESTIONS, answers):
        if idx is None or idx < 0 or idx >= len(q["options"]):
            continue
        opt = q["options"][idx]
        out.append({
            "question_id": q["id"],
            "prompt": q["prompt"],
            "answer_text": opt["text"],
            "answer_emoji": opt["emoji"],
        })
    return out


# ---------- 6. TCG Live decklist export ----------
def to_ptcg_live_text(cards: list[dict]) -> str:
    """Format a decklist as TCG Live import text.

    The scraped data does not include set codes / numbers, so we output
    quantity + name grouped by type. Most community deck-builder tools
    accept this format and will prompt for set selection on import.
    """
    by_type: dict[str, list[dict]] = {"Pokemon": [], "Trainer": [], "Energy": []}
    for c in cards or []:
        t = c.get("card_type") or "Other"
        if t not in by_type:
            by_type[t] = []
        by_type[t].append(c)

    def _section(label: str, items: list[dict]) -> str:
        items = sorted(items, key=lambda c: (-int(c.get("quantity") or 0), c.get("card_name", "")))
        total = sum(int(c.get("quantity") or 0) for c in items)
        lines = [f"{label}: {total}"]
        for c in items:
            qty = int(c.get("quantity") or 0)
            name = (c.get("card_name") or "").strip()
            if qty < 1 or not name:
                continue
            sc = (c.get("set_code") or "").strip()
            cn = (c.get("card_number") or "").strip()
            if sc and cn:
                lines.append(f"{qty} {name} {sc} {cn}")
            elif sc:
                lines.append(f"{qty} {name} {sc}")
            else:
                lines.append(f"{qty} {name}")
        return "\n".join(lines)

    parts = []
    for label, key in (("Pokémon", "Pokemon"), ("Trainer", "Trainer"), ("Energy", "Energy")):
        items = by_type.get(key, [])
        if items:
            parts.append(_section(label, items))
    other = by_type.get("Other", [])
    if other:
        parts.append(_section("Other", other))

    total = sum(int(c.get("quantity") or 0) for c in (cards or []))
    parts.append(f"Total Cards: {total}")
    return "\n\n".join(parts)
