"""Our validation key, rebuilt from the dataset README story (blueprint §1). Account numbers are the README's."""

ROLES = {
    "32784519066": ("V1", "victim"), "4012000100093561": ("V2", "victim"), "918010043377251": ("V3", "victim"),
    "50200087431926": ("L1a", "mule"), "71405003318": ("L1b", "mule"), "6012874419": ("L1c", "mule"),
    "39871045562": ("L2a", "mule"), "922020061187415": ("L2b", "mule"), "631000109874412": ("L2c", "mule"),
    "626501524879": ("L3a", "mule"), "29840100017733": ("L3b", "mule"),
    "4911276654": ("K1", "hard_negative"), "50200099812345": ("K2", "hard_negative"),
}
LAYER = {"L1a": 1, "L1b": 1, "L1c": 1, "L2a": 2, "L2b": 2, "L2c": 2, "L3a": 3, "L3b": 3}
TRAIL = {   # README: who each victim's money must reach
    "V1": {"l1": {"L1a"}, "l2_any": {"L2a", "L2b", "L2c"}, "l3_any": {"L3a", "L3b"}, "exits_any": {"cash_atm", "crypto_p2p"}},
    "V2": {"l1": {"L1b"}, "l2_any": {"L2a", "L2b", "L2c"}, "l3_any": {"L3a", "L3b"}, "exits_any": {"cash_atm", "crypto_p2p"}},
    "V3": {"l1": {"L1c"}, "l2_all": {"L2b", "L2c"}, "l3_any": {"L3a", "L3b"}, "exits_any": {"cash_atm", "crypto_p2p"}},
}
CASE_OF = {"V1": "CASE-A", "V2": "CASE-A", "V3": "CASE-B"}
CROSSCASE = {"L2b", "L2c"}
PIVOT_DOMAIN = "fintrade-max.com"
ORIGIN_IP = "198.51.100.23"
CGNAT_IP = "198.51.100.150"
OPERATOR_SUBSCRIBER = "+919672300418"


def role_of(account_id: str) -> tuple[str, str] | None:
    return ROLES.get(account_id.split(":")[-1].lstrip("0"))
