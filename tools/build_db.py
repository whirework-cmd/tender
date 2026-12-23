#!/usr/bin/env python3
"""標案情報資料庫：把影片相關標案預先抓下來，給網頁直接讀（不用每次現場向 pcc-api 一件件要）。

  python3 tools/build_db.py --out site/data [--minutes 150]

做的事（每次執行都從上次的進度接著做，時間到就收工）：
  1. 補當天與前幾天的新公告（listbydate），符合關鍵字的加進索引
  2. 歷史回補：每個關鍵字用 searchbytitle 一路翻到 FLOOR（只做一次）
  3. 逐案抓詳細資料（各家投標廠商、標價、底價…），新案優先；決標後會再更新
輸出：
  index.json        所有符合關鍵字的公告摘要（一則一列）
  case/xx.json      案件詳細資料（依 sha1 前兩碼分 256 檔）
  meta.json         更新時間、關鍵字涵蓋範圍、進度
  state.json        已抓詳細資料的紀錄（給下次接續用）
資料來源：政府電子採購網公開公告，經 g0v pcc-api（https://pcc-api.openfun.app）。
"""
import argparse
import gzip
import datetime as dt
import hashlib
import json
import os
import random
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

API = "https://pcc-api.openfun.app/api"
UA = "gov-tender-db/1.0 (+https://whirework-cmd.github.io/tender/)"
# 收錄關鍵字（標題含任一個就收）；紀錄片已被「紀錄」涵蓋
KEYWORDS = ["影片", "影音", "宣傳片", "形象片", "微電影", "短片", "動畫", "直播", "拍攝", "攝影", "錄影",
            "空拍", "剪輯", "多媒體", "紀錄", "記錄", "後製", "錄製", "製播", "數位課程", "線上課程", "Podcast", "MV", "形象"]
FLOOR = 20160101          # 索引收到這天
DETAIL_FLOOR = 20210101   # 詳細資料預先抓到這天（更舊的網頁要用時才現場抓）
STRONG = ["影片", "宣傳片", "形象片", "微電影", "紀錄片", "短片", "動畫", "直播", "拍攝", "空拍", "剪輯", "影音",
          "後製", "數位課程"]
NOISE = ["監視", "攝影機", "錄影機", "紀錄器", "記錄器", "設備", "器材", "主機", "鏡頭", "耗材", "會議記錄",
         "會議紀錄", "逐字", "聽打", "打字", "電腦", "系統建置", "維護", "無人機", "審查"]

T0 = time.time()
STATS = {"calls": 0, "limited": 0}


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


class Out(Exception):
    pass


# ---------------------------------------------------------------- HTTP（慢慢來）
TOKEN = os.environ.get("PCC_TOKEN", "").strip()
MIN_IV = 1.0 if TOKEN else 6.0   # 沒金鑰時每 6 秒一次（訪客額度很低）
IV = [MIN_IV]
LAST = [0.0]


def get(path, params, budget_end):
    url = f"{API}/{path}?" + urllib.parse.urlencode(params)
    wait429 = 60
    for i in range(8):
        if time.time() > budget_end:
            raise Out()
        w = LAST[0] + IV[0] - time.time()
        if w > 0:
            time.sleep(w)
        LAST[0] = time.time()
        try:
            hd = {"User-Agent": UA}
            if TOKEN:
                hd["Authorization"] = "Bearer " + TOKEN
            req = urllib.request.Request(url, headers=hd)
            with urllib.request.urlopen(req, timeout=60) as r:
                d = json.loads(r.read().decode("utf-8"))
            STATS["calls"] += 1
            IV[0] = max(MIN_IV, IV[0] * 0.98)
            return d
        except urllib.error.HTTPError as e:
            if e.code == 429:
                STATS["limited"] += 1
                IV[0] = min(20.0, IV[0] * 1.6)
                ra = e.headers.get("Retry-After")
                s = int(ra) if ra and ra.isdigit() else wait429
                log(f"被限流，等 {s} 秒（間隔調為 {IV[0]:.1f}s）")
                time.sleep(max(0, min(s, 900, budget_end - time.time())))
                wait429 = min(wait429 * 2, 900)
            elif e.code in (404, 400):
                return None
            else:
                time.sleep(5 * (i + 1))
        except Exception as e:  # noqa
            log("連線錯誤", e)
            time.sleep(5 * (i + 1))
    raise RuntimeError("一直失敗：" + url)


# ---------------------------------------------------------------- 資料
def load(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:  # noqa
        return default


def save(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, path)


def kind_of(t):
    t = t or ""
    if "無法決標" in t:
        return "failed"
    if "決標" in t:
        return "award"
    if "招標" in t or "報價單" in t or "企劃書" in t:
        return "tender"
    return "other"


def matches(title):
    return any(k in (title or "") for k in KEYWORDS)


def noise(title):
    t = title or ""
    return any(n in t for n in NOISE) and not any(s in t for s in STRONG)


def row_of(r):
    b = r.get("brief") or {}
    cs = b.get("companies") or {}
    return [int(r.get("date") or 0), r.get("filename") or "", r.get("unit_id") or "", r.get("job_number") or "",
            b.get("type") or "", b.get("title") or "", r.get("unit_name") or "", b.get("category") or "",
            list(cs.get("ids") or []), list(cs.get("names") or [])]


def rkey(row):
    return f"{row[2]}|{row[3]}|{row[1]}|{row[0]}"


def ckey(uid, job):
    return f"{uid}|{job}"


def shard_of(key):
    return hashlib.sha1(key.encode("utf-8")).hexdigest()[:2]


KEEP_PREFIX = ("採購資料:預算金額", "已公告資料:預算金額", "採購資料:標的分類", "已公告資料:標的分類", "招標資料:",
               "領投開標:截止投標", "領投開標:開標時間", "領投開標:是否須繳納押標金", "領投開標:是否提供電子投標",
               "領投開標:收受投標文件地點", "其他:是否訂有後續擴充", "採購資料:是否訂有後續擴充", "其他:廠商資格摘要",
               "決標資料:", "投標廠商:")


def slim_detail(det):
    out = {}
    for k, v in (det or {}).items():
        if (k == "url" or k.startswith(KEEP_PREFIX) or k.endswith("履約地點") or "底價金額" in k
                or (k.startswith("決標品項:") and ("得標廠商" in k))):
            if k == "其他:廠商資格摘要" and isinstance(v, str):
                v = v[:400]
            out[k] = v
    return out


def slim_case(d):
    recs = []
    for r in d.get("records") or []:
        recs.append({"date": r.get("date"), "filename": r.get("filename"), "unit_id": r.get("unit_id"),
                     "unit_name": r.get("unit_name"), "job_number": r.get("job_number"),
                     "brief": {k: v for k, v in (r.get("brief") or {}).items() if k in ("type", "title", "category", "companies")},
                     "detail": slim_detail(r.get("detail"))})
    return {"unit_name": d.get("unit_name"), "records": recs}


# ---------------------------------------------------------------- 給網頁下載的壓縮檔
def publish(out, all_rows, meta):
    """pub/*.json.gz：index-old（很少變）、index-new（最近幾個月）、recent（最近案子的詳細資料）、case/xx。
    meta["pub"] 記每個檔的內容雜湊，網頁只重新下載有變的檔。"""
    today = dt.date.today()
    y, m = (today.year, today.month - 3) if today.month > 3 else (today.year - 1, today.month + 9)
    cut = y * 10000 + m * 100 + 1
    pub = {}

    def put(name, obj):
        raw = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        path = os.path.join(out, "pub", name + ".json.gz")
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as f:
            f.write(gzip.compress(raw, 9, mtime=0))
        pub[name] = hashlib.sha1(raw).hexdigest()[:10]

    put("index-old", [r for r in all_rows if r[0] < cut])
    put("index-new", [r for r in all_rows if r[0] >= cut])
    recent = {}
    for i in range(256):
        s = f"{i:02x}"
        cases = load(os.path.join(out, "case", f"{s}.json"), {})
        if cases:
            put("case/" + s, cases)
        for k, c in cases.items():
            if max(int(r["date"]) for r in c["records"]) >= cut:
                recent[k] = c
    put("recent", recent)
    meta["pub"] = pub


# ---------------------------------------------------------------- 主程式
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--minutes", type=float, default=150)
    ap.add_argument("--days", type=int, default=4, help="每次補最近幾天的每日公告")
    a = ap.parse_args()
    end = T0 + a.minutes * 60
    out = a.out
    meta = load(os.path.join(out, "meta.json"), {})
    idx = load(os.path.join(out, "index.json"), {"rows": []})
    rows = {rkey(r): r for r in idx.get("rows", [])}
    cover = meta.get("keywords", {})        # 關鍵字 → 涵蓋到的最早日期（0＝完整到 FLOOR）
    progress = meta.get("backfill", {})     # 關鍵字 → 下一頁
    shards = {}
    state = load(os.path.join(out, "state.json"), {})
    fetched = state.get("fetched", {})      # 案件 → 抓詳細資料時最新公告日期
    dirty_shards = set()
    today = dt.date.today()

    def shard(s):
        if s not in shards:
            shards[s] = load(os.path.join(out, "case", f"{s}.json"), {})
        return shards[s]

    def add(r):
        row = row_of(r)
        if row[0] and row[0] >= FLOOR and matches(row[5]):
            rows[rkey(row)] = row

    def flush(final=False):
        for s in dirty_shards:
            save(os.path.join(out, "case", f"{s}.json"), shards[s])
        dirty_shards.clear()
        all_rows = sorted(rows.values(), key=lambda r: (-r[0], r[2], r[3], r[1]))
        save(os.path.join(out, "index.json"), {"v": 1, "rows": all_rows})
        meta.update({"v": 1, "updated": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
                     "floor": FLOOR, "detail_floor": DETAIL_FLOOR, "keywords": cover, "backfill": progress,
                     "rows": len(all_rows), "cases": len(fetched),
                     "source": "政府電子採購網公開公告，經 g0v pcc-api（https://pcc-api.openfun.app）"})
        if final:
            publish(out, all_rows, meta)
        save(os.path.join(out, "meta.json"), meta)
        save(os.path.join(out, "state.json"), {"fetched": fetched})
        if final:
            log(f"存檔：{len(all_rows)} 則公告、{len(fetched)} 件詳細資料")

    def details(floor):
        latest, titles = {}, {}
        for r in rows.values():
            ck = ckey(r[2], r[3])
            if r[0] > latest.get(ck, 0):
                latest[ck] = r[0]
                titles[ck] = r[5]
        todo = [ck for ck, d in latest.items()
                if d >= floor and not noise(titles[ck]) and fetched.get(ck, 0) < d]
        todo.sort(key=lambda ck: -latest[ck])
        log(f"待抓詳細資料 {len(todo)} 件（{floor} 之後）")
        for n, ck in enumerate(todo, 1):
            uid, job = ck.split("|", 1)
            d = get("tender", {"unit_id": uid, "job_number": job}, end)
            if d and d.get("records"):
                s = shard_of(ck)
                shard(s)[ck] = slim_case(d)
                dirty_shards.add(s)
                for r in d["records"]:
                    add(r)
            fetched[ck] = latest[ck]
            if n % 200 == 0:
                log(f"詳細資料 {n}/{len(todo)}（API {STATS['calls']} 次、限流 {STATS['limited']} 次）")
                flush()

    try:
        # 1. 每日新公告
        for i in range(a.days):
            day = today - dt.timedelta(days=i)
            d = get("listbydate", {"date": day.strftime("%Y%m%d")}, end) or {}
            n0 = len(rows)
            for r in d.get("records") or []:
                add(r)
            log(f"{day} 每日公告 {len(d.get('records') or [])} 則，新增 {len(rows) - n0} 則")

        # 2. 最近的案子先抓詳細資料（網頁預設搜「招標中」，只看近 75 天）
        details(int((today - dt.timedelta(days=80)).strftime("%Y%m%d")))

        # 3. 歷史回補（關鍵字逐頁）
        for k in KEYWORDS:
            if k in cover:
                continue
            page = progress.get(k, 1)
            while True:
                d = get("searchbytitle", {"query": k, "page": page}, end) or {}
                recs = d.get("records") or []
                for r in recs:
                    add(r)
                last_date = int(recs[-1]["date"]) if recs else 0
                tp = d.get("total_pages") or 1
                if not recs or page >= tp or last_date < FLOOR:
                    # 翻到底：100 頁上限還沒到 FLOOR 的話，記下涵蓋到哪天
                    cover[k] = 0 if (not recs or last_date < FLOOR or tp < 100) else last_date
                    progress.pop(k, None)
                    log(f"「{k}」回補完成（{page} 頁，涵蓋到 {cover[k] or FLOOR}）")
                    break
                page += 1
                progress[k] = page
                if page % 10 == 0:
                    log(f"「{k}」第 {page} 頁（{last_date}），索引 {len(rows)} 則")
                    flush()

        # 4. 其餘案子的詳細資料
        details(DETAIL_FLOOR)
    except Out:
        log("時間到，下次接著做")
    except Exception as e:  # noqa  被擋太久等：先存已抓到的，下次接著做
        log("中斷：", e)
    finally:
        flush(final=True)
        log(f"本次 API {STATS['calls']} 次、被限流 {STATS['limited']} 次、{(time.time() - T0) / 60:.1f} 分鐘")


if __name__ == "__main__":
    main()
