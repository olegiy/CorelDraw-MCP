"""Локальный редактор профиля модели из Print Hub."""

import asyncio
import json
import os
import sys
from pathlib import Path
from urllib.parse import urlsplit

from pydantic import SecretStr, ValidationError

from .contracts import AgentError, ProfileSnapshot, new_id
from .provider_probe import check_tools
from .settings import Settings, local_endpoint
from .streaming import strict_json


async def handle(settings, command, probe=check_tools):
    profiles = await settings.list_profiles()
    existing = profiles[0] if profiles else None
    action = command["action"]
    if action == "load":
        return existing
    if action not in {"save", "test"}:
        raise ValueError
    current = existing.model_dump(mode="json") if existing else None
    expected = command.get("expected")
    if current != expected:
        raise AgentError("PROFILE_CHANGED", "Профиль изменился. Откройте настройки заново.")

    url = command["baseUrl"].strip()
    model = command["model"].strip()
    profile = ProfileSnapshot(
        id=existing.id if existing else new_id(), model=model, name=model[:120], base_url=url,
        local=local_endpoint(url), allow_lan_http=command["allowLanHttp"] and urlsplit(url).scheme == "http",
        reasoning_effort="max" if command["useMax"] else None, stream_responses=command["streamResponses"],
    )
    raw_key = command.get("key") or ""
    if len(raw_key) > 4096 or any(not 32 <= ord(char) <= 126 for char in raw_key):
        raise AgentError("CREDENTIAL_INVALID", "Проверьте API-ключ.")
    secret = SecretStr(raw_key) if raw_key else None
    if action == "save":
        return await settings.save(profile, secret)
    if secret is None and existing and existing.base_url == profile.base_url:
        frozen = await settings.freeze(existing.id)
        if frozen.profile != existing:
            raise AgentError("PROFILE_CHANGED", "Профиль изменился. Откройте настройки заново.")
        secret = frozen.secret
    await probe(profile, secret or SecretStr(""))
    return existing


if __name__ == "__main__":
    try:
        payload = sys.stdin.buffer.read(32769)
        if len(payload) > 32768:
            raise ValueError
        data = strict_json(payload)
        directory = Path(os.environ["LOCALAPPDATA"]) / "CorelDrawAgent"
        result = asyncio.run(handle(Settings(directory), data))
        response = {"profile": result.model_dump(mode="json") if result else None}
    except AgentError as error:
        response = {"error": error.message}
    except (ValidationError, ValueError, TypeError, KeyError, OSError):
        response = {"error": "Проверьте адрес API, название модели и доступ к локальному профилю."}
    print(json.dumps(response, ensure_ascii=True))
