# -*- coding: utf-8 -*-
"""按「月份 × 区域」汇总 sales.csv，写出 summary.csv。"""
import csv
import re
import unicodedata
from collections import OrderedDict
from decimal import Decimal

REGIONS = ["华东", "华南", "华北", "西南"]


def clean_text(value):
    """去掉半角/全角空白，并把全角字符转成半角。"""
    return unicodedata.normalize("NFKC", value).replace(" ", "").replace("\u3000", "")


def parse_date(value):
    text = clean_text(value)
    if re.fullmatch(r"\d{8}", text):
        return f"{text[:4]}-{text[4:6]}-{text[6:]}"
    match = re.fullmatch(r"(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})", text)
    if match:
        year, month, day = map(int, match.groups())
        return f"{year:04d}-{month:02d}-{day:02d}"
    match = re.fullmatch(r"(\d{4})年(\d{1,2})月(\d{1,2})日", text)
    if match:
        year, month, day = map(int, match.groups())
        return f"{year:04d}-{month:02d}-{day:02d}"
    raise ValueError(f"无法识别的日期: {value!r}")


def parse_amount(value):
    text = clean_text(value).replace(",", "").lstrip("¥￥")
    return Decimal(text)


def parse_region(value):
    region = clean_text(value)
    if region not in REGIONS:
        raise ValueError(f"未知区域: {value!r}")
    return region


def main():
    orders = OrderedDict()  # 订单号 -> (月份, 区域, 金额)，同一订单只保留一次
    with open("sales.csv", encoding="utf-8-sig", newline="") as src:
        for row in csv.DictReader(src):
            order_id = clean_text(row["订单号"])
            if not order_id or order_id in orders:
                continue
            orders[order_id] = (
                parse_date(row["下单日期"])[:7],
                parse_region(row["区域"]),
                parse_amount(row["金额"]),
            )

    stats = {}
    for month, region, amount in orders.values():
        key = (month, region)
        count, total = stats.get(key, (0, Decimal("0")))
        stats[key] = (count + 1, total + amount)

    rows = sorted(stats.items(), key=lambda kv: (kv[0][0], REGIONS.index(kv[0][1])))

    with open("summary.csv", "w", encoding="utf-8", newline="") as dst:
        writer = csv.writer(dst, lineterminator="\n")
        writer.writerow(["月份", "区域", "订单数", "销售额"])
        for (month, region), (count, total) in rows:
            writer.writerow([month, region, count, f"{total:.2f}"])


if __name__ == "__main__":
    main()
