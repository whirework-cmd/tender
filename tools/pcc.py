#!/usr/bin/env python3
"""政府標案情報工具。

資料來源：g0v pcc-api（https://pcc-api.openfun.app，整理自政府電子採購網公開公告）。
只用 Python 標準函式庫。結果以 JSON 印到 stdout，快取放在 ~/.cache/gov-tender。

子指令：
  search     關鍵字搜尋公告（OR / 排除詞 / 類型 / 天數 / 機關）
  new        最近 N 天新上網的招標案（每日追蹤用）
  case       單案完整歷程：投標廠商、各家標價、底價、未得標原因、歷年同名案
  bidders    推估可能來投的廠商（依同名案歷年投標者 + 同類案常客）
  price      出價分析：同類案決標價占預算幾成，依投標家數分層
  vendor     廠商報告：得標率、得標金額、常去的機關、對手（輸給誰、贏過誰）
  h2h        兩家廠商逐案交手紀錄
  unit       機關報告：競爭程度、常得標廠商、發案月份、固定週期案
  market     某類案子歷年件數、競爭程度、決標成數
  retender   推估快要再招標的固定週期案
  find       查機關代碼 / 廠商統編
"""
import argparse
import datetime as dt
import difflib
import hashlib
import json
import os
import re
import statistics
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor

API = "https://pcc-api.openfun.app/api"
VIEW = "https://openfunltd.github.io/pcc-viewer/tender.html"
CACHE = os.path.expanduser("~/.cache/gov-tender")
UA = "gov-tender-skill/1.0"
PARTIAL = []  # 掃描中途被限流時記下來，輸出時附上
TODAY = dt.date.today()

# ---------------------------------------------------------------- HTTP + 快取


def _cache_path(url):
    return os.path.join(CACHE, hashlib.sha1(url.encode()).hexdigest()[:20] + ".json")


_PLOCK = threading.Lock()
_PAGE_LABEL = {"searchbytitle": "搜尋公告", "searchbycompanyid": "讀取廠商紀錄", "searchbycompanyname": "比對廠商名稱",
               "listbyunit": "讀取機關案件", "listbydate": "讀取每日公告", "unit": "讀取機關清單"}


class CooldownError(RuntimeError):
    """資料來源限流中：整個查詢直接停，不要記成「部分結果」"""


COOLDOWN = os.path.join(CACHE, ".cooldown")


def cooldown_left():
    try:
        until = float(open(COOLDOWN).read().split()[0])
    except Exception:  # noqa
        return 0
    return max(0, until - time.time())


def start_cooldown():
    """被 429 就停：5 分鐘；30 分鐘內又被擋就加倍（最多 30 分鐘）。重試只會讓限制越拉越長。"""
    now = time.time()
    try:
        _, at, mins = (float(x) for x in open(COOLDOWN).read().split())
        mins = min(30, mins * 2) if now - at < 1800 else 5
    except Exception:  # noqa
        mins = 5
    os.makedirs(CACHE, exist_ok=True)
    with open(COOLDOWN, "w") as f:
        f.write(f"{now + mins * 60} {now} {mins}")
    return mins


def cooldown_error():
    m = max(1, int(cooldown_left() // 60 + 1))
    return CooldownError(f"資料來源暫時限制查詢次數，為了不讓限制越拉越長，先暫停查詢。請 {m} 分鐘後再查"
                         "（查過的資料都已暫存，再查會從中斷的地方接著跑）。")


def progress(msg):
    """給網頁看的進度（寫到 stderr，以 @@P 開頭）"""
    with _PLOCK:
        sys.stderr.write("@@P " + msg + "\n")
        sys.stderr.flush()


def get(path, params=None, ttl=3600, perm_if=None):
    """GET JSON。ttl 秒；None = 永久快取；0 = 不用快取。perm_if(data) 為真就永久快取（例：已決標的案子）。"""
    url = f"{API}/{path}"
    if params:
        url += "?" + urllib.parse.urlencode(params)
    cp = _cache_path(url)
    if ttl != 0 and os.path.exists(cp):
        if ttl is None or os.path.exists(cp + ".perm") or time.time() - os.path.getmtime(cp) < ttl:
            try:
                with open(cp, encoding="utf-8") as f:
                    return json.load(f)
            except Exception:
                pass
    if cooldown_left():
        raise cooldown_error()
    last = None
    if path in _PAGE_LABEL:
        pg = (params or {}).get("page")
        progress(_PAGE_LABEL[path] + (f"（第 {pg} 頁）" if pg else "") + "…")
    for i in range(4):
        if cooldown_left():
            raise cooldown_error()
        throttle()
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=40) as r:
                data = json.loads(r.read().decode("utf-8"))
            os.makedirs(CACHE, exist_ok=True)
            with open(cp, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False)
            if perm_if and perm_if(data):
                open(cp + ".perm", "w").close()
            rate_feedback(False)
            return data
        except urllib.error.HTTPError as e:
            last = e
            if e.code == 429:
                start_cooldown()
                raise cooldown_error()
            time.sleep(2 * (i + 1))
        except Exception as e:  # noqa
            last = e
            time.sleep(2 * (i + 1))
    raise RuntimeError(f"API 失敗：{url}：{last}")


MIN_INTERVAL = 1.5   # 順利時最快的請求間隔（秒）；一次一筆
MAX_INTERVAL = 6.0   # 一直被限流時最慢的間隔


def _rate_file(update):
    """讀寫共用的節流狀態「上次請求時間 目前間隔」，所有程序共用（網頁同時查好幾項也不會一起狂打）。"""
    import fcntl
    os.makedirs(CACHE, exist_ok=True)
    with open(os.path.join(CACHE, ".rate"), "a+") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        f.seek(0)
        try:
            lastt, iv = (float(x) for x in f.read().split())
        except ValueError:
            lastt, iv = 0.0, MIN_INTERVAL
        lastt, iv = update(lastt, iv)
        f.seek(0)
        f.truncate()
        f.write(f"{lastt} {iv}")
        f.flush()
        fcntl.flock(f, fcntl.LOCK_UN)


def throttle():
    def upd(lastt, iv):
        wait = lastt + iv - time.time()
        if wait > 0:
            time.sleep(wait)
        return time.time(), iv
    _rate_file(upd)


def rate_feedback(limited):
    """被 429 就把間隔加倍；成功就慢慢加快。"""
    if limited:
        _rate_file(lambda t, iv: (time.time(), min(MAX_INTERVAL, max(iv * 2, 1.5))))
    else:
        _rate_file(lambda t, iv: (t, max(MIN_INTERVAL, iv * 0.95)))


def pmap(fn, items, workers=1, label="分析案件"):
    workers = 1  # 一次只查一筆，比較不會被限流
    items = list(items)
    n, done = len(items), [0]
    if n > 1:
        progress(f"{label} 0/{n}")

    def wrap(x):
        r = fn(x)
        with _PLOCK:
            done[0] += 1
            k = done[0]
        if n > 1 and (k == n or k % max(1, n // 40) == 0):
            progress(f"{label} {k}/{n}")
        return r
    with ThreadPoolExecutor(workers) as ex:
        return list(ex.map(wrap, items))


# ---------------------------------------------------------------- 解析工具


def money(s):
    if s is None:
        return None
    m = re.sub(r"[^\d]", "", str(s).split("元")[0])
    return int(m) if m else None


def kind_of(t):
    t = t or ""
    if "無法決標" in t:
        return "failed"
    if "決標" in t:
        return "award"
    if "招標" in t or "報價單" in t or "企劃書" in t:
        return "tender"
    if "徵求" in t or "閱覽" in t or "預告" in t:
        return "pre"
    return "other"


def roc_to_iso(s):
    """115/12/01 17:00 → 2026-12-01 17:00"""
    if not s:
        return None
    m = re.match(r"\s*(\d{2,3})/(\d{1,2})/(\d{1,2})(.*)", str(s))
    if not m:
        return s
    y, mo, d, rest = m.groups()
    return f"{int(y) + 1911:04d}-{int(mo):02d}-{int(d):02d}{rest.rstrip()}"


def ymd(i):
    s = str(i)
    return dt.date(int(s[:4]), int(s[4:6]), int(s[6:8]))


def core_title(t):
    """去掉年度、期別、括號等，用來比對「同名案」。"""
    t = t or ""
    t = re.sub(r"[（(][^）)]{0,20}[）)]", "", t)
    t = re.sub(r"(民國)?\d{2,4}\s*([-~～至、及]\s*\d{2,4}\s*)?(年度|年)", "", t)
    t = re.sub(r"20\d\d", "", t)
    t = re.sub(r"(上|下)半(年度|年)?", "", t)
    t = re.sub(r"第?[一二三四五六七八九十\d]+(期|次|梯次|季)", "", t)
    t = re.sub(r"[\s\-_‧．·、,，。「」『』\"“”:：/]", "", t)
    return t


def same_title(a, b):
    ca, cb = core_title(a), core_title(b)
    if not ca or not cb:
        return False
    return ca == cb or difflib.SequenceMatcher(None, ca, cb).ratio() >= 0.88


def split_terms(q):
    """'影片 OR 影音 -維護' → (['影片','影音'], ['維護'])"""
    excl = re.findall(r"(?:^|\s)-(\S+)", q)
    q2 = re.sub(r"(?:^|\s)-\S+", " ", q)
    ors = [p.strip() for p in re.split(r"\s+OR\s+", q2) if p.strip()]
    return ors, excl


def title_match(title, ors, excl):
    title = title or ""
    if any(e in title for e in excl):
        return False
    if not ors:
        return True
    for p in ors:
        if all(w in title for w in p.split()):
            return True
    return False


def pct(vals, p):
    vals = sorted(v for v in vals if v is not None)
    if not vals:
        return None
    k = (len(vals) - 1) * p
    f = int(k)
    c = min(f + 1, len(vals) - 1)
    return round(vals[f] + (vals[c] - vals[f]) * (k - f), 4)


def r1(x):
    return None if x is None else round(x, 1)


def case_key(r):
    return (r.get("unit_id"), r.get("job_number"))


def brief_row(r):
    b = r.get("brief", {})
    return {
        "date": r.get("date"),
        "type": b.get("type"),
        "title": b.get("title"),
        "unit_name": r.get("unit_name"),
        "unit_id": r.get("unit_id"),
        "job_number": r.get("job_number"),
        "category": b.get("category"),
        "bidders_n": len((b.get("companies") or {}).get("ids") or []) if kind_of(b.get("type")) == "award" else None,
    }


# ---------------------------------------------------------------- 搜尋


def search_raw(query, max_pages=3, since=None):
    """呼叫 searchbytitle，依日期新到舊翻頁；since(date) 之前就停。"""
    out = []
    for page in range(1, max_pages + 1):
        try:
            d = get("searchbytitle", {"query": query, "page": page}, ttl=3600)
        except CooldownError:
            raise
        except RuntimeError:
            if page == 1:
                raise
            PARTIAL.append(f"「{query}」只掃到第 {page - 1} 頁（資料來源限流）")
            break
        recs = d.get("records") or []
        out.extend(recs)
        if not recs or page >= (d.get("total_pages") or 1):
            break
        if since and ymd(recs[-1]["date"]) < since:
            break
    if since:
        out = [r for r in out if ymd(r["date"]) >= since]
    return out


def search_multi(q, max_pages=3, since=None, unit=None):
    ors, excl = split_terms(q)
    seen, out = set(), []
    for term in ors or [""]:
        for r in search_raw(term, max_pages, since):
            if unit and not str(r.get("unit_id", "")).startswith(unit):
                continue
            if not title_match(r["brief"].get("title"), ors, excl):
                continue
            k = (r.get("unit_id"), r.get("job_number"), r.get("filename"))
            if k in seen:
                continue
            seen.add(k)
            out.append(r)
    out.sort(key=lambda r: r["date"], reverse=True)
    return out


def latest_per_case(recs):
    """同一案只留最新一則公告。"""
    best = {}
    for r in recs:
        k = case_key(r)
        if k not in best or r["date"] > best[k]["date"]:
            best[k] = r
    return sorted(best.values(), key=lambda r: r["date"], reverse=True)


# ---------------------------------------------------------------- 單案


def fetch_case(unit_id, job):
    # 先用短快取抓；若已決標/無法決標，就把結果當成長期有效
    def final(d):
        rs = d.get("records") or []
        if not rs:
            return False
        last = max(rs, key=lambda r: (r["date"], r.get("filename", "")))
        return kind_of(last["brief"].get("type")) in ("award", "failed")
    return get("tender", {"unit_id": unit_id, "job_number": job}, ttl=3 * 3600, perm_if=final)


def parse_case(d, unit_id=None, job=None):
    recs = sorted(d.get("records") or [], key=lambda r: (r["date"], r.get("filename", "")))
    if not recs:
        return None
    case = {
        "title": recs[-1]["brief"].get("title"),
        "unit_name": d.get("unit_name") or recs[-1].get("unit_name"),
        "unit_id": unit_id or recs[-1].get("unit_id"),
        "job_number": job or recs[-1].get("job_number"),
        "events": [{"date": r["date"], "type": r["brief"].get("type")} for r in recs],
    }
    last = recs[-1]
    case["view_url"] = VIEW + "?" + urllib.parse.urlencode({"unit_id": case["unit_id"], "job_number": case["job_number"]})
    case["official_url"] = next((r["detail"]["url"] for r in reversed(recs)
                                 if str((r.get("detail") or {}).get("url", "")).startswith("http")), None)
    kinds = [kind_of(r["brief"].get("type")) for r in recs]
    case["failed_times"] = len({r["date"] for r, k in zip(recs, kinds) if k == "failed"})
    tenders = [r for r, k in zip(recs, kinds) if k == "tender"]
    awards = [r for r, k in zip(recs, kinds) if k == "award"]

    def first(detail, *names):
        for n in names:
            if n in detail and detail[n] not in (None, ""):
                return detail[n]
        return None

    det_all = {}
    for r in recs:
        det_all.update(r.get("detail") or {})
    case["budget"] = money(first(det_all, "採購資料:預算金額", "已公告資料:預算金額"))
    case["category"] = first(det_all, "採購資料:標的分類", "已公告資料:標的分類")
    loc = [v for k, v in det_all.items() if k.endswith("履約地點")]
    case["location"] = loc[0] if loc else None

    if tenders:
        td = tenders[-1].get("detail") or {}
        case["tender_info"] = {
            "招標方式": first(td, "招標資料:招標方式"),
            "決標方式": first(td, "招標資料:決標方式"),
            "訂有底價": first(td, "招標資料:是否訂有底價"),
            "價格納入評選": first(td, "招標資料:價格是否納入評選"),
            "截止投標": roc_to_iso(first(td, "領投開標:截止投標")),
            "開標時間": roc_to_iso(first(td, "領投開標:開標時間")),
            "押標金": first(td, "領投開標:是否須繳納押標金"),
            "電子投標": first(td, "領投開標:是否提供電子投標"),
            "收受投標文件地點": first(td, "領投開標:收受投標文件地點"),
            "後續擴充": first(td, "其他:是否訂有後續擴充", "採購資料:是否訂有後續擴充"),
            "廠商資格": (first(td, "其他:廠商資格摘要") or "")[:300] or None,
        }
        case["deadline"] = (case["tender_info"]["截止投標"] or "")[:10] or None
    if awards:
        ad = awards[-1].get("detail") or {}
        aw = {
            "決標日期": roc_to_iso(first(ad, "決標資料:決標日期")),
            "總決標金額": money(first(ad, "決標資料:總決標金額")),
            "底價": money(next((v for k, v in ad.items() if "底價金額" in k), None)),
        }
        bidders = defaultdict(dict)
        for k, v in ad.items():
            m = re.match(r"^投標廠商:投標廠商(\d+):(.+)$", k)
            if m:
                bidders[int(m.group(1))][m.group(2)] = v
        losers, winners_orig = {}, {}
        for k, v in ad.items():
            m = re.match(r"^決標品項:第\d+品項:未得標廠商(\d+):(.+)$", k)
            if m:
                losers.setdefault(m.group(1), {})[m.group(2)] = v
            m = re.match(r"^決標品項:第\d+品項:得標廠商(\d+):(.+)$", k)
            if m:
                winners_orig.setdefault(m.group(1), {})[m.group(2)] = v
        loser_by_name = {x.get("未得標廠商"): x for x in losers.values()}
        win_by_name = {x.get("得標廠商"): x for x in winners_orig.values()}
        blist = []
        for n in sorted(bidders):
            b = bidders[n]
            name = b.get("廠商名稱")
            won = b.get("是否得標") == "是"
            row = {
                "name": name,
                "id": b.get("廠商代碼"),
                "won": won,
                "city": (re.findall(r"\d{3}\s*(\S{2}[市縣])", b.get("廠商地址") or "") or [None])[0],
            }
            if won:
                row["award"] = money(b.get("決標金額"))
                row["bid"] = money((win_by_name.get(name) or {}).get("得標廠商原始投標金額"))
            else:
                lo = loser_by_name.get(name) or {}
                row["bid"] = money(lo.get("標價金額"))
                row["qualified"] = lo.get("是否合格")
                row["lose_reason"] = lo.get("未得標原因")
            blist.append(row)
        aw["bidders"] = blist
        aw["bidders_n"] = money(first(ad, "投標廠商:投標廠商家數")) or len(blist)
        aw["winners"] = [b["name"] for b in blist if b["won"]]
        if case["budget"] and aw["總決標金額"]:
            aw["award_ratio"] = round(aw["總決標金額"] / case["budget"], 4)
        if case["budget"] and aw["底價"]:
            aw["reserve_ratio"] = round(aw["底價"] / case["budget"], 4)
        case["award"] = aw
    # 狀態
    k = kinds[-1]
    if k == "award":
        case["status"] = "已決標"
    elif k == "failed":
        case["status"] = "無法決標（流標/廢標）"
    elif k == "tender":
        dl = case.get("deadline")
        case["status"] = "招標中" if (dl and dl >= TODAY.isoformat()) else "已截標、尚未決標"
    else:
        case["status"] = last["brief"].get("type")
    return case


def get_case(unit_id, job):
    try:
        return parse_case(fetch_case(unit_id, job), unit_id, job)
    except CooldownError:
        raise
    except Exception as e:  # noqa
        return {"unit_id": unit_id, "job_number": job, "error": str(e)}


def case_history(case, max_rounds=8):
    """同機關、同名（去年度）的歷年案。"""
    core = core_title(case["title"])
    if not core:
        return []
    qs = [core[:30]]
    if len(core) > 12:
        qs.append(core[:12])
    recs = []
    for q in qs:
        try:
            recs = search_raw(q, max_pages=3)
        except CooldownError:
            raise
        except Exception:
            recs = []
        recs = [r for r in recs if r.get("unit_id") == case["unit_id"]
                and same_title(r["brief"].get("title"), case["title"])]
        if recs:
            break
    jobs = []
    for r in latest_per_case(recs):
        if r.get("job_number") != case["job_number"]:
            jobs.append((r["unit_id"], r["job_number"]))
    jobs = jobs[:max_rounds]
    rounds = []
    for c in pmap(lambda j: get_case(*j), jobs):
        if not c or c.get("error"):
            continue
        aw = c.get("award") or {}
        rounds.append({
            "year": str(c["events"][0]["date"])[:4],
            "title": c["title"],
            "job_number": c["job_number"],
            "first_notice_month": str(c["events"][0]["date"])[:6],
            "status": c["status"],
            "budget": c.get("budget"),
            "award": aw.get("總決標金額"),
            "reserve": aw.get("底價"),
            "award_ratio": aw.get("award_ratio"),
            "bidders_n": aw.get("bidders_n"),
            "winners": aw.get("winners"),
            "bidders": [{"name": b["name"], "bid": b.get("bid"), "won": b["won"],
                         "lose_reason": b.get("lose_reason")} for b in aw.get("bidders", [])],
            "failed_times": c.get("failed_times"),
        })
    rounds.sort(key=lambda x: x["first_notice_month"], reverse=True)
    return rounds


def history_summary(rounds):
    done = [r for r in rounds if r.get("winners")]
    if not done:
        return None
    ws = [", ".join(r["winners"]) for r in done]
    streak = 1
    for w in ws[1:]:
        if w == ws[0]:
            streak += 1
        else:
            break
    bn = [r["bidders_n"] for r in done if r.get("bidders_n")]
    ratios = [r["award_ratio"] for r in done if r.get("award_ratio")]
    months = [int(r["first_notice_month"][4:]) for r in rounds]
    return {
        "rounds": len(rounds),
        "latest_winner": ws[0],
        "latest_winner_streak": streak,
        "winner_counts": Counter(ws).most_common(),
        "avg_bidders": r1(statistics.mean(bn)) if bn else None,
        "sole_bid_rounds": f"{sum(1 for b in bn if b == 1)}/{len(bn)}",
        "median_award_ratio": pct(ratios, 0.5),
        "usual_notice_month": Counter(months).most_common(1)[0][0] if months else None,
    }


# ---------------------------------------------------------------- 指令實作


def cmd_search(a):
    since = TODAY - dt.timedelta(days=a.days) if a.days else None
    if a.year:
        since = dt.date(a.year, 1, 1)
    recs = search_multi(a.q, max_pages=a.pages, since=since, unit=a.unit)
    if a.year:
        recs = [r for r in recs if str(r["date"]).startswith(str(a.year))]
    cases = latest_per_case(recs)
    if a.open:
        a.kind = "tender"
        cutoff = int((TODAY - dt.timedelta(days=75)).strftime("%Y%m%d"))
        cases = [r for r in cases if r["date"] >= cutoff]
    if a.kind:
        cases = [r for r in cases if kind_of(r["brief"].get("type")) == a.kind]
    total = len(cases)
    rows = [brief_row(r) for r in cases[: a.limit * (4 if a.open or a.budget_min or a.budget_max else 1)]]
    if a.detail or a.open or a.budget_min or a.budget_max:
        dets = pmap(lambda r: get_case(r["unit_id"], r["job_number"]), rows)
        for r, c in zip(rows, dets):
            if c and not c.get("error"):
                r.update({"budget": c.get("budget"), "deadline": c.get("deadline"), "status": c.get("status"),
                          "location": c.get("location"), "failed_times": c.get("failed_times")})
                if c.get("award"):
                    r["winners"] = c["award"].get("winners")
                    r["award"] = c["award"].get("總決標金額")
        if a.open:
            rows = [r for r in rows if r.get("status") == "招標中"]
        if a.budget_min:
            rows = [r for r in rows if (r.get("budget") or 0) >= a.budget_min]
        if a.budget_max:
            rows = [r for r in rows if r.get("budget") and r["budget"] <= a.budget_max]
    out({"query": a.q, "matched_cases_in_scanned_pages": total, "shown": len(rows[: a.limit]),
         "note": "scanned_pages 每頁 100 則公告；要找更舊的用 --pages 加大",
         "results": rows[: a.limit]})


def cmd_new(a):
    ors, excl = split_terms(a.q or "")
    rows, seen = [], set()
    for i in range(a.days):
        day = TODAY - dt.timedelta(days=i)
        ttl = 3600 if i < 2 else None
        try:
            d = get("listbydate", {"date": day.strftime("%Y%m%d")}, ttl=ttl)
        except CooldownError:
            raise
        except Exception as e:  # noqa
            PARTIAL.append(f"{day:%m/%d} 的公告沒抓到（{str(e)[:60]}）")
            continue
        for r in d.get("records") or []:
            b = r.get("brief", {})
            t = b.get("type", "")
            if kind_of(t) != "tender" or "更正" in t:
                continue
            if not title_match(b.get("title"), ors, excl):
                continue
            k = case_key(r)
            if k in seen:
                continue
            seen.add(k)
            rows.append(brief_row(r))
    rows.sort(key=lambda r: r["date"], reverse=True)
    rows = rows[: a.limit]
    for r, c in zip(rows, pmap(lambda r: get_case(r["unit_id"], r["job_number"]), rows)):
        if c and not c.get("error"):
            r.update({"budget": c.get("budget"), "deadline": c.get("deadline"),
                      "location": c.get("location"), "failed_times": c.get("failed_times")})
    out({"query": a.q, "days": a.days, "count": len(rows), "results": rows})


def cmd_case(a):
    c = get_case(a.unit, a.job)
    if not c or c.get("error"):
        out(c or {"error": "查無此案"})
        return
    if not a.no_history:
        rounds = case_history(c)
        c["history"] = {"summary": history_summary(rounds), "rounds": rounds}
    out(c)


def peers_from_market(q, years=3, sample=60, region=None):
    since = dt.date(TODAY.year - years, TODAY.month, 1)
    ors, excl = split_terms(q)
    per_term = max(10, sample // max(1, len(ors)) + 5)

    def scan(term):
        got = []
        for page in range(1, 11):
            try:
                d = get("searchbytitle", {"query": term, "page": page}, ttl=3600)
            except CooldownError:
                raise
            except RuntimeError:
                PARTIAL.append(f"同類案「{term}」只掃到第 {page - 1} 頁（資料來源限流）")
                break
            rs = d.get("records") or []
            for r in rs:
                if ymd(r["date"]) >= since and kind_of(r["brief"].get("type")) == "award" \
                        and title_match(r["brief"].get("title"), ors, excl):
                    got.append(r)
            if len({case_key(r) for r in got}) >= per_term or not rs or ymd(rs[-1]["date"]) < since \
                    or page >= (d.get("total_pages") or 1):
                break
        return got

    recs = [r for rs in pmap(scan, ors or [q], label="掃描關鍵字") for r in rs]
    awards = latest_per_case(recs)[:sample]
    cases = [c for c in pmap(lambda r: get_case(r["unit_id"], r["job_number"]), awards)
             if c and not c.get("error") and c.get("award")]
    if region:
        cases = [c for c in cases if region in (c.get("location") or "") or region in (c.get("unit_name") or "")]
    return cases


def cmd_bidders(a):
    c = get_case(a.unit, a.job)
    rounds = case_history(c)
    score = defaultdict(lambda: {"score": 0.0, "history_bids": 0, "history_wins": 0, "peer_bids": 0,
                                 "peer_wins": 0, "bids_list": [], "city": None})
    for r in rounds:
        for b in r.get("bidders", []):
            s = score[b["name"]]
            s["history_bids"] += 1
            s["score"] += 3
            if b["won"]:
                s["history_wins"] += 1
                s["score"] += 2
            if b.get("bid") and r.get("budget"):
                s["bids_list"].append(b["bid"] / r["budget"])
    peers = []
    if a.q:
        peers = peers_from_market(a.q, years=3, sample=a.sample)
        for pc in peers:
            for b in pc["award"]["bidders"]:
                s = score[b["name"]]
                s["peer_bids"] += 1
                s["score"] += 0.7
                s["city"] = s["city"] or b.get("city")
                if b["won"]:
                    s["peer_wins"] += 1
                    s["score"] += 0.5
                if b.get("bid") and pc.get("budget"):
                    s["bids_list"].append(b["bid"] / pc["budget"])
    ranked = sorted(score.items(), key=lambda kv: kv[1]["score"], reverse=True)[: a.limit]
    res = []
    for name, s in ranked:
        bids = s.pop("bids_list")
        n = s["history_bids"] + s["peer_bids"]
        w = s["history_wins"] + s["peer_wins"]
        res.append({"name": name, **{k: v for k, v in s.items() if k != "score"},
                    "win_rate_in_sample": round(w / n, 2) if n else None,
                    "median_bid_ratio": pct(bids, 0.5)})
    out({"case": c.get("title"), "status": c.get("status"),
         "basis": f"同名案歷年 {len(rounds)} 輪" + (f" + 「{a.q}」近 3 年 {len(peers)} 件同類決標案" if a.q else ""),
         "note": "依公開決標紀錄推估，不是領標或投標名單；實際投標廠商以決標公告為準。",
         "history_summary": history_summary(rounds), "likely_bidders": res})


def tier(n):
    if not n:
        return None
    return "1家" if n == 1 else ("2家" if n == 2 else "3家以上")


def cmd_price(a):
    c = get_case(a.unit, a.job) if a.unit else None
    rounds = case_history(c) if c else []
    peers = peers_from_market(a.q, years=a.years, sample=a.sample, region=a.region) if a.q else []
    rows = []
    for r in rounds:
        if r.get("award_ratio"):
            rows.append(("history", r["bidders_n"], r["award_ratio"],
                         (r["reserve"] / r["budget"]) if r.get("reserve") and r.get("budget") else None))
    for pc in peers:
        aw = pc["award"]
        if aw.get("award_ratio"):
            rows.append(("peer", aw.get("bidders_n"), aw["award_ratio"], aw.get("reserve_ratio")))
    by_tier = defaultdict(list)
    for _, n, ratio, _ in rows:
        by_tier[tier(n)].append(ratio)
    tiers = {}
    for t, v in by_tier.items():
        if t:
            tiers[t] = {"n": len(v), "p25": pct(v, .25), "median": pct(v, .5), "p75": pct(v, .75)}
    allr = [x[2] for x in rows]
    reserves = [x[3] for x in rows if x[3]]
    budget = c.get("budget") if c else None
    bands = None
    if allr:
        bands = {
            "保守（容易得標）": pct(allr, .25),
            "中間": pct(allr, .5),
            "積極（利潤較高）": pct(allr, .75),
        }
        if budget:
            bands = {k: {"ratio": v, "amount": round(budget * v)} for k, v in bands.items()}
    method = ((c or {}).get("tender_info") or {}).get("決標方式")
    out({
        "case": (c or {}).get("title"), "budget": budget, "決標方式": method,
        "sample": {"history_rounds": len([x for x in rows if x[0] == "history"]),
                   "peer_cases": len([x for x in rows if x[0] == "peer"])},
        "award_ratio_by_bidders": tiers,
        "reserve_ratio": {"n": len(reserves), "p25": pct(reserves, .25), "median": pct(reserves, .5),
                          "p75": pct(reserves, .75)} if reserves else None,
        "price_bands": bands,
        "history_rounds": [{k: r[k] for k in ("year", "budget", "reserve", "award", "award_ratio", "bidders_n", "winners")}
                           for r in rounds],
        "note": "award_ratio = 決標金額 / 預算。最有利標且固定價格的案子成數接近 100%，比的是企劃不是價格；"
                "最低標才需要看底價分布。樣本少於 8 件時只當參考。",
    })


CANON = {"艷": "豔", "臺": "台", "羣": "群", "峯": "峰", "裏": "裡", "衆": "眾", "啓": "啟", "綫": "線",
         "双": "雙", "麪": "麵", "鄕": "鄉", "緑": "綠", "銹": "鏽", "滙": "匯", "着": "著"}
VARIANTS = {**CANON, **{v: k for k, v in CANON.items()}}
SUFFIXES = ["股份有限公司", "企業有限公司", "有限公司", "工作室", "工作坊", "企業社", "藝術社", "製作社",
            "公司", "商行", "社", "行"]


def _norm(t):
    return "".join(CANON.get(ch, ch) for ch in t or "")


def _vendor_queries(q):
    """依序產生要試的查詢字：原字、異體字、去掉公司型態後綴（可能逐層去掉）"""
    seen, out = set(), []
    def add(x):
        x = x.strip()
        if len(x) >= 2 and x not in seen:
            seen.add(x); out.append(x)
    add(q)
    alt = "".join(VARIANTS.get(ch, ch) for ch in q)
    add(alt)
    for base in (q, alt):
        b = base
        for _ in range(3):
            for suf in SUFFIXES:
                if b.endswith(suf) and len(b) - len(suf) >= 2:
                    b = b[: -len(suf)]
                    add(b)
                    break
    return out


def resolve_vendor(q):
    q = q.strip()
    if re.fullmatch(r"\d{8}", q):
        return q, None
    nq = _norm(q)
    for i, term in enumerate(_vendor_queries(q)):
        d = get("searchbycompanyname", {"query": term, "page": 1}, ttl=86400)
        nt = _norm(term)
        cnt, names = Counter(), {}
        for r in d.get("records") or []:
            cs = r["brief"].get("companies") or {}
            for vid, n in zip(cs.get("ids") or [], cs.get("names") or []):
                if nt in _norm(n):
                    cnt[vid] += 1
                    names[vid] = n
        if not cnt:
            continue
        # 完全同名（忽略異體字）優先，其次出現次數
        ranked = sorted(cnt, key=lambda v: (_norm(names[v]) != nq, -cnt[v]))
        cands = [{"id": v, "name": names[v], "hits": cnt[v]} for v in ranked[:8]]
        exact = _norm(cands[0]["name"]) == nq
        # 只有去後綴才找到、又有好幾家時，不要自己挑，讓使用者選
        if not exact and term != q and len(cands) > 1 and _norm(term) != nq:
            return None, cands
        return cands[0]["id"], cands
    return None, []


def vendor_award_cases(vid, years, limit):
    since = dt.date(TODAY.year - years, TODAY.month, 1)
    recs = []
    for page in range(1, 30):
        try:
            d = get("searchbycompanyid", {"query": vid, "page": page}, ttl=6 * 3600)
        except CooldownError:
            raise
        except RuntimeError:
            if page == 1:
                raise
            PARTIAL.append(f"只掃到第 {page - 1} 頁（資料來源限流）")
            break
        rs = d.get("records") or []
        recs.extend(rs)
        if not rs or page >= (d.get("total_pages") or 1) or ymd(rs[-1]["date"]) < since:
            break
    recs = [r for r in recs if ymd(r["date"]) >= since and kind_of(r["brief"].get("type")) == "award"]
    awards = latest_per_case(recs)
    total = len(awards)
    cases = [c for c in pmap(lambda r: get_case(r["unit_id"], r["job_number"]), awards[:limit])
             if c and not c.get("error") and c.get("award")]
    return total, cases


def registry_name(vid):
    """從 g0v 公司登記資料查統編名稱（查不到回 None）"""
    url = f"https://company.g0v.ronny.tw/api/show/{vid}"
    cp = _cache_path(url)
    try:
        if os.path.exists(cp) and time.time() - os.path.getmtime(cp) < 30 * 86400:
            d = json.load(open(cp, encoding="utf-8"))
        else:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=15) as r:
                d = json.loads(r.read().decode("utf-8"))
            json.dump(d, open(cp, "w", encoding="utf-8"), ensure_ascii=False)
        x = d.get("data") or {}
        name = x.get("公司名稱") or x.get("商業名稱") or (x.get("財政部") or {}).get("營業人名稱")
        if isinstance(name, list):
            name = name[0] if name else None
        status = x.get("公司狀況") or x.get("現況")
        return {"name": name, "status": status, "address": x.get("公司所在地") or x.get("地址")} if name else None
    except Exception:  # noqa
        return None


def cmd_vendor(a):
    vid, cands = resolve_vendor(a.name)
    if not vid:
        if cands:
            out({"error": "有幾家名稱相近的廠商，請點選正確的那一家（或改用統編查）", "query": a.name, "candidates": cands})
        else:
            out({"error": "找不到廠商。政府資料只收有投過標的廠商；可改用統編，或只輸入名稱中的關鍵幾個字", "query": a.name})
        return
    total, cases = vendor_award_cases(vid, a.years, a.limit)
    if not cases:
        reg = registry_name(vid) if re.fullmatch(r"\d{8}", a.name.strip()) else None
        who = f"{reg['name']}（統編 {vid}）" if reg else f"統編 {vid}"
        if total:
            msg = f"{who}近 {a.years} 年沒有投標紀錄，可以把年數調大再查。"
        else:
            msg = (f"{who}在政府採購資料裡查不到任何投標或得標紀錄。"
                   "常見原因：沒投過政府標案、只做 10 萬元以下的小額採購（不必上網公告）、"
                   "或只當過別家的下包。")
        out({"error": msg, "registry": reg, "query": a.name})
        return
    bids = wins = 0
    won_amt = 0
    units, rivals, lost_to, beat = Counter(), Counter(), Counter(), Counter()
    ratios, recent, by_year = [], [], defaultdict(lambda: [0, 0, 0])
    name = None
    for c in cases:
        aw = c["award"]
        me = next((b for b in aw["bidders"] if b.get("id") == vid), None)
        if not me:
            continue
        name = name or me["name"]
        bids += 1
        y = str(c["events"][-1]["date"])[:4]
        by_year[y][0] += 1
        units[c["unit_name"]] += 1
        others = [b for b in aw["bidders"] if b.get("id") != vid]
        for o in others:
            rivals[o["name"]] += 1
        if me["won"]:
            wins += 1
            by_year[y][1] += 1
            amt = me.get("award") or aw.get("總決標金額") or 0
            won_amt += amt
            by_year[y][2] += amt
            if aw.get("award_ratio"):
                ratios.append(aw["award_ratio"])
            for o in others:
                beat[o["name"]] += 1
        else:
            for w in aw["winners"]:
                lost_to[w] += 1
        if len(recent) < a.show:
            recent.append({"date": c["events"][-1]["date"], "title": c["title"], "unit": c["unit_name"],
                           "unit_id": c.get("unit_id"), "job_number": c.get("job_number"),
                           "budget": c.get("budget"), "won": me["won"], "my_bid": me.get("bid"),
                           "award": aw.get("總決標金額"), "winners": aw["winners"], "bidders_n": aw.get("bidders_n"),
                           "lose_reason": me.get("lose_reason")})
    out({
        "vendor": name or (cands[0]["name"] if cands else vid), "id": vid,
        "candidates": cands,
        "period": f"近 {a.years} 年",
        "award_notices_total": total, "analyzed": bids,
        "bids": bids, "wins": wins, "win_rate": round(wins / bids, 3) if bids else None,
        "won_amount": won_amt, "median_award_ratio_when_won": pct(ratios, .5),
        "by_year": {y: {"bids": v[0], "wins": v[1], "won_amount": v[2]} for y, v in sorted(by_year.items())},
        "top_units": units.most_common(10),
        "rivals_most_met": rivals.most_common(10),
        "lost_to": lost_to.most_common(10),
        "beat": beat.most_common(10),
        "recent": recent,
        "note": f"只分析最近 {a.limit} 件決標公告（--limit 可加大）。" if total > a.limit else None,
    })


def cmd_h2h(a):
    va, ca = resolve_vendor(a.a)
    vb, cb = resolve_vendor(a.b)
    if not va or not vb:
        miss = [x for x, v in ((a.a, va), (a.b, vb)) if not v]
        out({"error": "找不到廠商：" + "、".join(miss) + "（可改用統編，或只輸入名稱中的關鍵幾個字）",
             "candidates": (ca if not va else []) + (cb if not vb else [])})
        return
    since = dt.date(TODAY.year - a.years, TODAY.month, 1)
    recs = []
    for page in range(1, 30):
        try:
            d = get("searchbycompanyid", {"query": va, "page": page}, ttl=6 * 3600)
        except CooldownError:
            raise
        except RuntimeError:
            if page == 1:
                raise
            PARTIAL.append(f"只掃到第 {page - 1} 頁（資料來源限流）")
            break
        rs = d.get("records") or []
        recs.extend(rs)
        if not rs or page >= (d.get("total_pages") or 1) or ymd(rs[-1]["date"]) < since:
            break
    both = [r for r in recs if ymd(r["date"]) >= since and kind_of(r["brief"].get("type")) == "award"
            and vb in ((r["brief"].get("companies") or {}).get("ids") or [])]
    cases = [c for c in pmap(lambda r: get_case(r["unit_id"], r["job_number"]), latest_per_case(both))
             if c and c.get("award")]
    rows, tally = [], Counter()
    for c in cases:
        bs = {b.get("id"): b for b in c["award"]["bidders"]}
        A, B = bs.get(va), bs.get(vb)
        if not A or not B:
            continue
        res = "A" if A["won"] else ("B" if B["won"] else "都沒得標")
        tally[res] += 1
        rows.append({"date": c["events"][-1]["date"], "title": c["title"], "unit": c["unit_name"],
                     "unit_id": c.get("unit_id"), "job_number": c.get("job_number"),
                     "budget": c.get("budget"), "A_bid": A.get("bid"), "B_bid": B.get("bid"),
                     "result": res, "winners": c["award"]["winners"], "bidders_n": c["award"].get("bidders_n")})
    out({"A": a.a, "A_id": va, "B": a.b, "B_id": vb, "period": f"近 {a.years} 年",
         "met": len(rows), "A_won": tally["A"], "B_won": tally["B"], "neither": tally["都沒得標"], "cases": rows})


def load_units():
    return get("unit", {"id": "x"}, ttl=7 * 86400)


def resolve_unit(q):
    if re.fullmatch(r"[\dA-Z]+(\.[\dA-Z]+)*", q):
        return q, load_units().get(q)
    units = load_units()
    hits = [(k, v) for k, v in units.items() if q.replace("臺", "台") in v.replace("臺", "台")]
    hits.sort(key=lambda kv: len(kv[1]))
    return (hits[0] if hits else (None, None))


def recurring_groups(recs, min_rounds=3):
    groups = defaultdict(list)
    for r in recs:
        groups[(r.get("unit_id"), core_title(r["brief"].get("title")))].append(r)
    res = []
    for (uid, core), rs in groups.items():
        years = {str(r["date"])[:4] for r in rs}
        if len(years) < min_rounds or not core:
            continue
        tmonths = Counter()
        for y in sorted(years, reverse=True):  # 月份平手時，以最近幾年的為準（Counter 依插入順序）
            ty = [r for r in rs if str(r["date"])[:4] == y and kind_of(r["brief"].get("type")) == "tender"]
            if ty:
                tmonths[min(int(str(r["date"])[4:6]) for r in ty)] += 1
        if not tmonths:
            continue
        months = list(tmonths.elements())
        mode = tmonths.most_common(1)[0][0]
        spread = max(abs(m - mode) for m in months)
        conf = "高" if spread <= 1 and len(years) >= 4 else ("中" if spread <= 2 else "低")
        latest = max(rs, key=lambda r: r["date"])
        last_date = ymd(latest["date"])
        tender_dates = [ymd(r["date"]) for r in rs if kind_of(r["brief"].get("type")) == "tender"]
        last_tender = max(tender_dates) if tender_dates else last_date
        nxt = dt.date(TODAY.year, mode, 1)
        if nxt < dt.date(TODAY.year, TODAY.month, 1):
            nxt = dt.date(TODAY.year + 1, mode, 1)
        # 這一輪已經招過了（近 300 天內有招標公告）→ 下一輪是隔年
        if (TODAY - last_tender).days < 300:
            cand = dt.date(last_tender.year + 1, mode, 1)
            if (cand - last_tender).days < 200:
                cand = dt.date(last_tender.year + 1, last_tender.month, 1)
            nxt = max(nxt, cand)
        posted = kind_of(latest["brief"].get("type")) == "tender" and (TODAY - last_date).days < 60
        res.append({"title": latest["brief"].get("title"), "unit_name": latest.get("unit_name"), "unit_id": uid,
                    "rounds": len(years), "years": sorted(years), "usual_tender_month": mode,
                    "next_estimate": "已上網" if posted else nxt.strftime("%Y-%m"),
                    "confidence": conf, "latest_job_number": latest.get("job_number"),
                    "latest_notice": latest["brief"].get("type"), "_award_recs": [r for r in rs if kind_of(r["brief"].get("type")) == "award"]})
    return res


def attach_last_winner(groups, cap=25):
    todo = [g for g in groups if g["_award_recs"]][:cap]
    lasts = [max(g["_award_recs"], key=lambda r: r["date"]) for g in todo]
    cases = pmap(lambda r: get_case(r["unit_id"], r["job_number"]), lasts)
    for g, c in zip(todo, cases):
        if c and c.get("award"):
            g["last_winner"] = c["award"]["winners"]
            g["last_award"] = c["award"].get("總決標金額")
            g["last_bidders_n"] = c["award"].get("bidders_n")
    for g in groups:
        bn = [len((r["brief"].get("companies") or {}).get("ids") or []) for r in g["_award_recs"]]
        g["avg_bidders"] = r1(statistics.mean(bn)) if bn else None
        g.pop("_award_recs", None)


def cmd_unit(a):
    uid, uname = resolve_unit(a.unit)
    if not uid:
        out({"error": "找不到機關", "query": a.unit})
        return
    since = dt.date(TODAY.year - a.years, 1, 1)
    recs = []
    for page in range(1, a.pages + 1):
        try:
            d = get("listbyunit", {"unit_id": uid, "page": page}, ttl=6 * 3600)
        except CooldownError:
            raise
        except RuntimeError:
            if page == 1:
                raise
            PARTIAL.append(f"只掃到第 {page - 1} 頁（資料來源限流）")
            break
        rs = d.get("records") or []
        uname = uname or d.get("unit_name")
        recs.extend(rs)
        if not rs or page >= (d.get("total_page") or 1) or ymd(rs[-1]["date"]) < since:
            break
    recs = [r for r in recs if ymd(r["date"]) >= since]
    if a.q:
        ors, excl = split_terms(a.q)
        recs = [r for r in recs if title_match(r["brief"].get("title"), ors, excl)]
    cases = latest_per_case(recs)
    kinds = Counter(kind_of(r["brief"].get("type")) for r in cases)
    awards = [r for r in cases if kind_of(r["brief"].get("type")) == "award"]
    bn = [len((r["brief"].get("companies") or {}).get("ids") or []) for r in awards]
    tender_months = Counter(int(str(r["date"])[4:6]) for r in recs
                            if kind_of(r["brief"].get("type")) == "tender" and "更正" not in r["brief"].get("type", ""))
    dets = [c for c in pmap(lambda r: get_case(r["unit_id"], r["job_number"]), awards[: a.limit])
            if c and c.get("award")]
    vend, vend_amt, ratios, reserve = Counter(), Counter(), [], []
    for c in dets:
        for w in c["award"]["winners"]:
            vend[w] += 1
            vend_amt[w] += c["award"].get("總決標金額") or 0
        if c["award"].get("award_ratio"):
            ratios.append(c["award"]["award_ratio"])
        if c["award"].get("reserve_ratio"):
            reserve.append(c["award"]["reserve_ratio"])
    top = vend.most_common(10)
    share = round(sum(n for _, n in vend.most_common(5)) / sum(vend.values()), 3) if vend else None
    groups = recurring_groups(recs)
    groups.sort(key=lambda g: (g["next_estimate"] == "已上網", g["next_estimate"]))
    attach_last_winner(groups[:15])
    out({
        "unit": uname, "unit_id": uid, "filter": a.q, "period": f"{since.year} 年起",
        "cases": len(cases), "by_status": dict(kinds),
        "fail_rate": round(kinds["failed"] / (kinds["award"] + kinds["failed"]), 3) if (kinds["award"] + kinds["failed"]) else None,
        "avg_bidders": r1(statistics.mean(bn)) if bn else None,
        "sole_bid_rate": round(sum(1 for b in bn if b == 1) / len(bn), 3) if bn else None,
        "tender_month_distribution": dict(sorted(tender_months.items())),
        "top_vendors_by_wins": [{"name": n, "wins": c, "amount": vend_amt[n]} for n, c in top],
        "top5_share_of_wins": share,
        "median_award_ratio": pct(ratios, .5), "median_reserve_ratio": pct(reserve, .5),
        "analyzed_awards": len(dets),
        "recurring_cases": groups[:15],
        "note": "recurring_cases 的 next_estimate 是依歷年招標月份推估，不是官方預告。",
    })


def cmd_market(a):
    since = dt.date(TODAY.year - a.years + 1, 1, 1)
    recs = search_multi(a.q, max_pages=a.pages, since=since, unit=a.unit)
    cases = latest_per_case(recs)
    per = defaultdict(lambda: {"cases": 0, "award": 0, "failed": 0, "bn": []})
    for r in cases:
        y = str(r["date"])[:4]
        k = kind_of(r["brief"].get("type"))
        per[y]["cases"] += 1
        if k == "award":
            per[y]["award"] += 1
            per[y]["bn"].append(len((r["brief"].get("companies") or {}).get("ids") or []))
        elif k == "failed":
            per[y]["failed"] += 1
    years = {}
    for y, v in sorted(per.items()):
        years[y] = {"cases": v["cases"], "awarded": v["award"], "failed": v["failed"],
                    "avg_bidders": r1(statistics.mean(v["bn"])) if v["bn"] else None,
                    "sole_bid_rate": round(sum(1 for b in v["bn"] if b == 1) / len(v["bn"]), 3) if v["bn"] else None}
    # 今年 vs 去年同期
    md = TODAY.strftime("%m%d")
    ytd = lambda y: sum(1 for r in cases if str(r["date"])[:4] == str(y) and str(r["date"])[4:] <= md
                        and kind_of(r["brief"].get("type")) == "award")
    awards = [r for r in cases if kind_of(r["brief"].get("type")) == "award"][: a.sample]
    dets = [c for c in pmap(lambda r: get_case(r["unit_id"], r["job_number"]), awards) if c and c.get("award")]
    by_tier, amts, winners = defaultdict(list), [], Counter()
    for c in dets:
        aw = c["award"]
        if aw.get("award_ratio"):
            by_tier[tier(aw.get("bidders_n"))].append(aw["award_ratio"])
        if aw.get("總決標金額"):
            amts.append(aw["總決標金額"])
        for w in aw["winners"]:
            winners[w] += 1
    out({
        "query": a.q, "years": years,
        "ytd_awards": {str(TODAY.year): ytd(TODAY.year), str(TODAY.year - 1): ytd(TODAY.year - 1)},
        "sample_awards": len(dets),
        "award_amount": {"p25": pct(amts, .25), "median": pct(amts, .5), "p75": pct(amts, .75)} if amts else None,
        "award_ratio_by_bidders": {t: {"n": len(v), "median": pct(v, .5), "p25": pct(v, .25), "p75": pct(v, .75)}
                                   for t, v in by_tier.items() if t},
        "top_winners_in_sample": winners.most_common(15),
        "note": f"件數來自標題關鍵字掃描（最多 {a.pages * 100} 則公告/每個關鍵字），金額與成數來自最近 {a.sample} 件決標案。",
    })


def cmd_retender(a):
    since = dt.date(TODAY.year - 6, 1, 1)
    recs = search_multi(a.q, max_pages=a.pages, since=since, unit=a.unit)
    groups = recurring_groups(recs, min_rounds=a.min_rounds)
    horizon = (TODAY + dt.timedelta(days=a.months * 31)).strftime("%Y-%m")
    groups = [g for g in groups if g["next_estimate"] == "已上網" or g["next_estimate"] <= horizon]
    order = {"高": 0, "中": 1, "低": 2}
    groups.sort(key=lambda g: (g["next_estimate"] == "已上網", g["next_estimate"], order[g["confidence"]]))
    groups = groups[: a.limit]
    attach_last_winner(groups)
    out({"query": a.q, "horizon_months": a.months, "count": len(groups), "results": groups,
         "note": "依同機關同名案歷年招標月份推估，不是官方預告；信心度：高=歷年月份差 ≤1 個月且 ≥4 輪，"
                 "中=差 ≤2 個月，低=其他。實際可能提前、延後、改名或停辦。"})


def cmd_find(a):
    res = {"query": a.name}
    try:
        units = load_units()
        q = a.name.replace("臺", "台")
        res["units"] = sorted([{"unit_id": k, "name": v} for k, v in units.items()
                               if q in v.replace("臺", "台")], key=lambda x: len(x["name"]))[:15]
    except CooldownError:
        raise
    except Exception as e:  # noqa
        res["units_error"] = str(e)
    try:
        _, cands = resolve_vendor(a.name)
        res["vendors"] = cands
    except CooldownError:
        raise
    except Exception as e:  # noqa
        res["vendors_error"] = str(e)
    out(res)


def out(obj):
    if PARTIAL and isinstance(obj, dict):
        obj["partial_warning"] = "；".join(dict.fromkeys(PARTIAL)) + "。結果不完整，稍後再查一次會補齊。"
    print(json.dumps(obj, ensure_ascii=False, indent=1, default=str))


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sp = p.add_subparsers(dest="cmd", required=True)

    s = sp.add_parser("search")
    s.add_argument("q")
    s.add_argument("--kind", choices=["tender", "award", "failed", "pre"])
    s.add_argument("--open", action="store_true", help="只留截止日還沒到的招標中案件")
    s.add_argument("--days", type=int)
    s.add_argument("--year", type=int)
    s.add_argument("--unit", help="機關代碼前綴（含下級機關）")
    s.add_argument("--budget-min", type=int)
    s.add_argument("--budget-max", type=int)
    s.add_argument("--detail", action="store_true", help="逐筆補預算、截止日、得標者")
    s.add_argument("--pages", type=int, default=3)
    s.add_argument("--limit", type=int, default=15)
    s.set_defaults(fn=cmd_search)

    s = sp.add_parser("new")
    s.add_argument("q", nargs="?", default="")
    s.add_argument("--days", type=int, default=1)
    s.add_argument("--limit", type=int, default=40)
    s.set_defaults(fn=cmd_new)

    s = sp.add_parser("case")
    s.add_argument("unit")
    s.add_argument("job")
    s.add_argument("--no-history", action="store_true")
    s.set_defaults(fn=cmd_case)

    s = sp.add_parser("bidders")
    s.add_argument("unit")
    s.add_argument("job")
    s.add_argument("--q", help="同類案關鍵字，例「影片 OR 宣傳片」")
    s.add_argument("--sample", type=int, default=40)
    s.add_argument("--limit", type=int, default=10)
    s.set_defaults(fn=cmd_bidders)

    s = sp.add_parser("price")
    s.add_argument("unit", nargs="?")
    s.add_argument("job", nargs="?")
    s.add_argument("--q")
    s.add_argument("--region")
    s.add_argument("--years", type=int, default=3)
    s.add_argument("--sample", type=int, default=40)
    s.set_defaults(fn=cmd_price)

    s = sp.add_parser("vendor")
    s.add_argument("name", help="廠商名稱片段或 8 碼統編")
    s.add_argument("--years", type=int, default=3)
    s.add_argument("--limit", type=int, default=80)
    s.add_argument("--show", type=int, default=15)
    s.set_defaults(fn=cmd_vendor)

    s = sp.add_parser("h2h")
    s.add_argument("a")
    s.add_argument("b")
    s.add_argument("--years", type=int, default=5)
    s.set_defaults(fn=cmd_h2h)

    s = sp.add_parser("unit")
    s.add_argument("unit", help="機關代碼或名稱")
    s.add_argument("--q", help="只看標題含這些字的案子")
    s.add_argument("--years", type=int, default=3)
    s.add_argument("--pages", type=int, default=5)
    s.add_argument("--limit", type=int, default=40)
    s.set_defaults(fn=cmd_unit)

    s = sp.add_parser("market")
    s.add_argument("q")
    s.add_argument("--years", type=int, default=5)
    s.add_argument("--unit")
    s.add_argument("--pages", type=int, default=6)
    s.add_argument("--sample", type=int, default=40)
    s.set_defaults(fn=cmd_market)

    s = sp.add_parser("retender")
    s.add_argument("q")
    s.add_argument("--unit")
    s.add_argument("--months", type=int, default=6)
    s.add_argument("--min-rounds", type=int, default=3)
    s.add_argument("--pages", type=int, default=6)
    s.add_argument("--limit", type=int, default=20)
    s.set_defaults(fn=cmd_retender)

    s = sp.add_parser("find")
    s.add_argument("name")
    s.set_defaults(fn=cmd_find)

    a = p.parse_args()
    try:
        a.fn(a)
    except RuntimeError as e:
        out({"error": str(e)})
        sys.exit(1)


if __name__ == "__main__":
    main()
