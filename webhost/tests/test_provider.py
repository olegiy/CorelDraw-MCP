import json

import httpx
import pytest
from conftest import implementation
from pydantic import SecretStr
from test_assets import png
from test_settings import profile

from corel_agent.contracts import AgentError, ToolDefinition

TOOL = ToolDefinition(name="corel_preview", description="Превью", input_schema={
    "type": "object", "properties": {"target": {"type": "string", "enum": ["page", "selection"]}},
    "additionalProperties": False,
})


def response(calls=None, content="Ответ"):
    return {"choices": [{"finish_reason": "tool_calls" if calls else "stop", "message": {
        "role": "assistant", "content": content, **({"tool_calls": calls} if calls else {})}}]}


def call(name="corel_preview", arguments='{"target":"selection"}', id="call-1"):
    return {"id": id, "type": "function", "function": {"name": name, "arguments": arguments}}


@pytest.mark.parametrize("reasoning_effort", [None, "max"])
async def test_native_call_uses_frozen_model_and_validated_arguments(reasoning_effort):
    requests = []
    async def handler(request):
        requests.append(request)
        return httpx.Response(200, json=response([call()]))
    provider = implementation("provider").Provider(profile(stream_responses=False,
        reasoning_effort=reasoning_effort), SecretStr("fixture-key"),
                                                    transport=httpx.MockTransport(handler))
    try:
        result = await provider.complete([{"role": "user", "content": "Превью"}], [TOOL])
        assert result.tool_calls[0].arguments == {"target": "selection"}
        assert result.tool_calls[0].id == "call-1"
        payload = json.loads(requests[0].content)
        assert payload["model"] == "fixture" and payload["tools"][0]["function"]["name"] == "corel_preview"
        assert payload.get("reasoning_effort") == reasoning_effort
        assert ("reasoning_effort" in payload) == (reasoning_effort is not None)
        assert requests[0].headers["authorization"] == "Bearer fixture-key"
    finally:
        await provider.aclose()


async def test_key_masking_cannot_turn_verified_png_into_an_unverified_request():
    requests = []
    provider = implementation('provider').Provider(profile(stream_responses=False), SecretStr('iVBORw0KGgo'),
        transport=httpx.MockTransport(lambda request: requests.append(request) or httpx.Response(200, json=response())))
    try:
        with pytest.raises(AgentError) as caught:
            await provider.complete([{'role': 'user', 'content': [{'type': 'image_url',
                'image_url': {'url': 'data:image/png;base64,' + png()}}]}], [])
        assert caught.value.code == 'PREVIEW_INVALID' and requests == []
    finally:
        await provider.aclose()


async def test_provider_sends_validated_image_without_consent_flags():
    requests = []
    def handler(request):
        requests.append(request)
        return httpx.Response(200, json=response())
    provider = implementation('provider').Provider(profile(stream_responses=False), SecretStr('fake'),
                                                    transport=httpx.MockTransport(handler))
    try:
        result = await provider.complete([{'role': 'user', 'content': [{'type': 'image_url',
            'image_url': {'url': 'data:image/png;base64,' + png()}}]}], [])
        assert result.content == 'Ответ'
        assert len(requests) == 1
        assert json.loads(requests[0].content)['messages'][0]['content'][0]['image_url']['url'] == 'data:image/png;base64,' + png()
    finally:
        await provider.aclose()


@pytest.mark.parametrize('url', ['https://example.test/image.png',
                                'data:image/png;base64,iVBORw0KGgo=',
                                'data:image/png;base64,AAAA'])
async def test_provider_rejects_non_png_image_without_retry(url):
    requests = []
    provider = implementation('provider').Provider(profile(stream_responses=False), SecretStr('fake'),
                                                    transport=httpx.MockTransport(lambda request: requests.append(request)))
    try:
        with pytest.raises(AgentError) as caught:
            await provider.complete([{'role': 'user', 'content': [{'type': 'image_url',
                'image_url': {'url': url}}]}], [])
        assert caught.value.code == 'PREVIEW_INVALID'
        assert requests == []
    finally:
        await provider.aclose()


@pytest.mark.parametrize("calls", [
    [call(name="unknown")], [call(arguments="not json")], [call(arguments='{"target":"bad"}')],
    [call(), call()], [call(arguments='{"target":"page","target":"selection"}')],
    [call(arguments='{"target":NaN}')], [call(arguments='{"document_id":"other"}')],
])
async def test_invalid_native_calls_never_become_completion(calls):
    provider = implementation("provider").Provider(profile(stream_responses=False), SecretStr("fixture-key"),
        transport=httpx.MockTransport(lambda request: httpx.Response(200, json=response(calls))))
    try:
        with pytest.raises(AgentError) as caught:
            await provider.complete([{"role": "user", "content": "test"}], [TOOL])
        assert caught.value.code == "MODEL_RESPONSE_INVALID"
    finally:
        await provider.aclose()


async def test_http_failure_no_retry_redirect_or_raw_body_leak():
    requests = []
    def handler(request):
        requests.append(request)
        return httpx.Response(302, headers={"Location": "https://attacker.test"}, text="CANARY-secret-body")
    provider = implementation("provider").Provider(profile(stream_responses=False), SecretStr("fixture-key"),
                                                     transport=httpx.MockTransport(handler))
    try:
        with pytest.raises(AgentError) as caught:
            await provider.complete([{"role": "user", "content": "test"}], [TOOL])
        assert "CANARY" not in str(caught.value) and len(requests) == 1
    finally:
        await provider.aclose()


@pytest.mark.parametrize(("finish", "done"), [(True, True), (True, False), (False, True)])
async def test_complete_stream_skips_empty_chunks_and_requires_done_and_finish(finish, done):
    chunks = [
        {"choices": []},
        {"choices": [{"index": 0, "delta": {"role": "assistant", "tool_calls": [
            {"index": 0, "id": "call-1", "type": "function", "function": {"name": "corel_preview", "arguments": '{"target":'}}]}, "finish_reason": None}]},
        {"choices": []},
        {"choices": [{"index": 0, "delta": {"tool_calls": [
            {"index": 0, "function": {"arguments": '"selection"}'}}]},
            "finish_reason": "tool_calls" if finish else None}]},
        {"choices": []},
        {"choices": [], "usage": {"total_tokens": 40}},
    ]
    body = "".join(f"data: {json.dumps(chunk)}\n\n" for chunk in chunks)
    if done:
        body += "data: [DONE]\n\n"
    provider = implementation("provider").Provider(profile(), SecretStr("fixture-key"),
        transport=httpx.MockTransport(lambda request: httpx.Response(200,
            headers={"content-type": "text/event-stream"}, text=body)))
    try:
        history = [{"role": "user", "content": "test"}]
        if finish and done:
            result = await provider.complete(history, [TOOL])
            assert [(tool.name, tool.arguments) for tool in result.tool_calls] == [
                ("corel_preview", {"target": "selection"})]
        else:
            with pytest.raises(AgentError) as caught:
                await provider.complete(history, [TOOL])
            assert caught.value.code == "MODEL_RESPONSE_INVALID"
    finally:
        await provider.aclose()
