#!/usr/bin/env python3
"""
Alexa 標準「買い物リスト」の未完了アイテムを取得し、
買い物レシピ GAS API (add_extra) へ一括転送して Alexa 側を完了チェックする同期スクリプト。

環境変数:
  ALEXA_LOGIN_DATA_JSON : aioamazondevices の login_data JSON文字列
  GAS_API_URL           : GAS Web App URL
  GAS_ACCESS_KEY        : GAS アクセスキー
"""
import asyncio
import json
import os
import sys
import urllib.request
from http import HTTPMethod
from pathlib import Path

from aiohttp import ClientSession
from aioamazondevices.api import AmazonEchoApi
from aioamazondevices.structures import AmazonSaveDataConfig


async def sync_alexa_shopping_list() -> int:
    login_raw = os.environ.get("ALEXA_LOGIN_DATA_JSON", "").strip()
    gas_url = os.environ.get("GAS_API_URL", "").strip()
    gas_key = os.environ.get("GAS_ACCESS_KEY", "").strip()

    if not login_raw or not gas_url or not gas_key:
        print("Missing required env vars: ALEXA_LOGIN_DATA_JSON, GAS_API_URL, GAS_ACCESS_KEY", file=sys.stderr)
        return 1

    login_data = json.loads(login_raw)
    email = login_data.get("email", "")
    password = login_data.get("password", "")
    domain = login_data.get("domain", "co.jp")
    base_url = f"https://www.amazon.{domain}"

    save_dir = Path("/tmp/alexa_sync_cache")
    save_dir.mkdir(parents=True, exist_ok=True)

    async with ClientSession() as session:
        api = AmazonEchoApi(
            client_session=session,
            login_email=email,
            login_password=password,
            save_data=AmazonSaveDataConfig(path=save_dir),
            login_data=login_data,
        )
        await api.login.login_mode_stored_data()

        # 1. リスト一覧を取得し、買い物リスト（SHOPPING_LIST / 買い物）を特定
        _, lists_res = await api._http_wrapper.session_request(
            method=HTTPMethod.POST,
            url=f"{base_url}/alexashoppinglists/api/v2/lists/fetch",
            input_data={},
            json_data=True,
        )
        if not lists_res or lists_res.status != 200:
            raise RuntimeError(f"Failed to fetch lists: status={getattr(lists_res, 'status', None)}")
        lists_json = await lists_res.json()
        list_infos = lists_json.get("listInfoList", [])

        shopping_list = None
        for info in list_infos:
            ltype = str(info.get("listType", "")).upper()
            lname = str(info.get("listName", ""))
            if ltype == "SHOPPING_LIST" or "買い物" in lname or "shopping" in lname.lower():
                shopping_list = info
                break
        if not shopping_list and list_infos:
            shopping_list = list_infos[0]
        if not shopping_list:
            print("No Alexa lists found.")
            return 0

        list_id = shopping_list["listId"]
        print(f"Target list: {shopping_list.get('listName')} ({list_id})")

        # 2. アイテム一覧を取得し、未完了 (ACTIVE) を抽出
        _, items_res = await api._http_wrapper.session_request(
            method=HTTPMethod.POST,
            url=f"{base_url}/alexashoppinglists/api/v2/lists/{list_id}/items/fetch?limit=100",
            input_data={},
            json_data=True,
        )
        if not items_res or items_res.status != 200:
            raise RuntimeError(f"Failed to fetch items: status={getattr(items_res, 'status', None)}")
        items_json = await items_res.json()
        raw_items = items_json.get("itemInfoList", [])

        active_items = [
            it for it in raw_items
            if str(it.get("itemStatus", "")).upper() == "ACTIVE" and str(it.get("itemName", "")).strip()
        ]
        if not active_items:
            print("No active items in Alexa shopping list.")
            return 0

        names = [str(it["itemName"]).strip() for it in active_items]
        print(f"Found {len(names)} active items: {names}")

        # 3. GAS API (add_extra) へ一括POST
        payload = json.dumps({
            "key": gas_key,
            "action": "add_extra",
            "name": "\n".join(names),
        }).encode("utf-8")
        req = urllib.request.Request(
            gas_url,
            data=payload,
            headers={"Content-Type": "text/plain;charset=utf-8"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=20) as resp:
            gas_body = json.loads(resp.read().decode("utf-8"))
        if not gas_body.get("ok"):
            raise RuntimeError(f"GAS add_extra failed: {gas_body}")
        print(f"Synced to GAS successfully (stateVersion={gas_body.get('stateVersion')})")

        # 4. 取り込んだアイテムを Alexa 側で完了 (COMPLETE) に更新
        completed = 0
        for it in active_items:
            item_id = it.get("itemId")
            version = it.get("version", 1)
            if not item_id:
                continue
            _, put_res = await api._http_wrapper.session_request(
                method=HTTPMethod.PUT,
                url=f"{base_url}/alexashoppinglists/api/v2/lists/{list_id}/items/{item_id}?version={version}",
                input_data={
                    "itemAttributesToUpdate": [{"type": "itemStatus", "value": "COMPLETE"}],
                    "itemAttributesToRemove": [],
                },
                json_data=True,
            )
            if put_res and put_res.status == 200:
                completed += 1
        print(f"Marked {completed}/{len(active_items)} items as COMPLETE in Alexa.")
        return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(sync_alexa_shopping_list()))
