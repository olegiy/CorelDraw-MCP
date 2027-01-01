from types import SimpleNamespace

import pytest
from pydantic import SecretStr
from test_settings import FakeVault, profile

from corel_agent.contracts import AgentError
from corel_agent.print_hub_profile import handle
from corel_agent.provider_probe import check_tools
from corel_agent.settings import Settings


async def test_print_hub_edits_shared_profile_and_tests_only_the_matching_key(tmp_path):
    settings = Settings(tmp_path, vault=FakeVault())
    old = await settings.save(profile(), SecretStr("fixture-key"))
    assert await handle(settings, {"action": "load"}) == old
    inputs = {"expected": old.model_dump(mode="json"), "baseUrl": old.base_url, "model": "new-model",
              "key": "", "useMax": True, "streamResponses": False, "allowLanHttp": False}
    checks = []

    async def probe(target, secret):
        checks.append((target.base_url, secret.get_secret_value()))

    await handle(settings, {"action": "test", **inputs}, probe)
    await handle(settings, {"action": "test", **inputs, "baseUrl": "https://provider.test/v1"}, probe)
    assert checks == [(old.base_url, "fixture-key"), ("https://provider.test/v1", "")]
    assert (await settings.list_profiles()) == [old]
    saved = await handle(settings, {"action": "save", **inputs})
    assert saved.model == "new-model" and saved.reasoning_effort == "max" and not saved.stream_responses
    assert saved.credential_revision == old.credential_revision
    assert (await settings.freeze(saved.id)).secret.get_secret_value() == "fixture-key"
    with pytest.raises(AgentError, match="Профиль изменился"):
        await handle(settings, {"action": "save", **inputs})


async def test_print_hub_probe_sends_only_text(monkeypatch):
    class TextProvider:
        def __init__(self, _profile, _secret):
            pass

        async def complete(self, messages, tools):
            assert len(messages) == 1 and isinstance(messages[0]["content"], str)
            assert [tool.name for tool in tools] == ["print_hub_probe"]
            return SimpleNamespace(tool_calls=[SimpleNamespace(name=tools[0].name, arguments={"ok": True})])

        async def aclose(self):
            pass

    monkeypatch.setattr("corel_agent.provider_probe.Provider", TextProvider)
    await check_tools(profile(), SecretStr("fixture-key"))
