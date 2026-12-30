"""Shared feature checks for local and NAS inventories. Standard library only; never emit values."""
from urllib.parse import urlsplit


def embedding(services):
    try:
        url = urlsplit(services["chat"].get("CHAT_PROJECT_EMBEDDING_URL", ""))
        if url.scheme == "https" and url.hostname and not url.username and not url.password:
            return ""
    except ValueError:
        pass
    return "需要可信的 HTTPS embedding 地址"


def code(services):
    for service in ("chat", "ambient"):
        env = services[service]
        if not (env.get("FAIRY_CODE_URL") or "").strip():
            return "缺少 FAIRY_CODE_URL"
        if not (env.get("FAIRY_CODE_TOKEN") or "").strip():
            return "缺少 FAIRY_CODE_TOKEN"
    return ""


def dream(services):
    if any(services["memory"].get(f"DREAM_{role}_TOKEN") for role in ("CHAT", "AMBIENT", "CODE")):
        return ""
    return "未配置任何 Dream 客户端令牌"


def bridge(services):
    token = services["chat"].get("FAIRY_CHAT_CONNECTOR_TOKEN")
    if not token or token != services["connector"].get("FAIRY_CHAT_CONNECTOR_TOKEN"):
        return "双方桥接令牌不一致"
    return ""


def http_origins(services):
    return "" if services["chat"].get("CHAT_HTTP_ENABLED") else "未设置 CHAT_HTTP_ORIGINS"


# Each validator declares its required services, checked before evaluating the rule.
VALIDATORS = {
    "embedding": (("chat",), embedding),
    "code": (("chat", "ambient"), code),
    "dream": (("memory",), dream),
    "bridge": (("chat", "connector"), bridge),
    "http_origins": (("chat",), http_origins),
}


def evaluate(services, rules):
    rows = {}

    def condition(item):
        names = [item["service"], *item["peers"]]
        missing = [name for name in names if name not in services]
        if missing:
            return "unknown", ", ".join(missing) + " 无可用状态"
        env = services[item["service"]]
        flag = item["switch"]
        if flag and env.get(flag) != "1":
            if item["fixed"]:
                return "off", "本机固定关闭"
            return "off", flag + " 未开启" if flag in env else "未注入 " + flag
        for dependency in item["requires"]:
            row = resolve(dependency)
            if row["status"] != "on":
                return row["status"], "依赖 " + dependency + "：" + row["reason"]
        missing = [name for name in item["env"] if not env.get(name)]
        if missing:
            return "off", "缺少 " + ", ".join(missing)
        if item["validator"]:
            reason = VALIDATORS[item["validator"]][1](services)
            if reason:
                return "off", reason
        return "on", ""

    def resolve(key):
        if key not in rows:
            item = rules[key]
            status, reason = condition(item)
            row = {"id": key, "title": item["name"], "status": status, "reason": reason}
            if item["switch"]:
                row.update(flag=item["switch"], fixed=item["fixed"])
            if "override" in item:
                row["requested"] = "on" if item["override"] else "off"
            rows[key] = row
        return rows[key]

    return [resolve(key) for key in rules]


def summarize(services, rules):
    rows = evaluate(services, rules)
    counts = {key: 0 for key in ("on", "off", "unknown")}
    for row in rows:
        counts[row["status"]] += 1
    return {"counts": counts, "features": rows}
