"""Pinned production recovery source, independently inspected on 2026-10-31.

This is a minimum preservation baseline, not permission to replace existing
records. Recovery appends absent events only. Never select a source by "latest".
"""

BLOB_NAME = "backups/prod/db-20261031-050206-527957.sqlite"
SIZE_BYTES = 149655552
SHA256 = "3f3a1979c8cde02ba315d61903ab9d9983f105c904ea3e3771b817709c010a27"
CORE_COUNTS = {
    "tournaments": 15, "players": 30823, "rounds": 123632, "decklists": 786247,
}
EVENT_COUNTS = {
    "https://labs.limitlesstcg.com/0062": {
        "players": 1723, "rounds": 7113, "decklists": 43722, "decklist_players": 1719,
    },
    "https://labs.limitlesstcg.com/0063": {
        "players": 2283, "rounds": 8825, "decklists": 58793, "decklist_players": 2270,
    },
    "https://labs.limitlesstcg.com/0064": {
        "players": 2511, "rounds": 10538, "decklists": 62992, "decklist_players": 2498,
    },
    "https://labs.limitlesstcg.com/0065": {
        "players": 1997, "rounds": 8154, "decklists": 51431, "decklist_players": 1991,
    },
    "https://labs.limitlesstcg.com/0066": {
        "players": 1164, "rounds": 4632, "decklists": 29136, "decklist_players": 1163,
    },
    "https://labs.limitlesstcg.com/0068": {
        "players": 2436, "rounds": 9449, "decklists": 60346, "decklist_players": 2425,
    },
    "https://labs.limitlesstcg.com/0070/standings": {
        "players": 4537, "rounds": 17596, "decklists": 115442, "decklist_players": 4522,
    },
    "https://labs.limitlesstcg.com/0071/standings": {
        "players": 1562, "rounds": 6298, "decklists": 40737, "decklist_players": 1562,
    },
    "https://labs.limitlesstcg.com/0072/standings": {
        "players": 3719, "rounds": 14756, "decklists": 95011, "decklist_players": 3713,
    },
    "https://labs.limitlesstcg.com/0073/standings": {
        "players": 946, "rounds": 3773, "decklists": 24275, "decklist_players": 945,
    },
    "https://labs.limitlesstcg.com/0074/standings": {
        "players": 3274, "rounds": 13905, "decklists": 84611, "decklist_players": 3272,
    },
    "https://labs.limitlesstcg.com/0075": {
        "players": 1242, "rounds": 5045, "decklists": 32267, "decklist_players": 1239,
    },
    "https://labs.limitlesstcg.com/0076": {
        "players": 3429, "rounds": 13548, "decklists": 87484, "decklist_players": 3417,
    },
    "https://labs.limitlesstcg.com/0077": {
        "players": 0, "rounds": 0, "decklists": 0, "decklist_players": 0,
    },
    "https://labs.limitlesstcg.com/0078": {
        "players": 0, "rounds": 0, "decklists": 0, "decklist_players": 0,
    },
}
