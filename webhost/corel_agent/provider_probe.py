"""Проверка API модели на синтетических данных."""

import asyncio
import base64
import io
import secrets
import sys
import warnings
from getpass import GetPassWarning, getpass

from PIL import Image
from pydantic import SecretStr, ValidationError

from .contracts import AgentError, ProfileSnapshot, ToolDefinition, new_id
from .provider import Provider


async def probe(provider):
    colors = ["red", "green", "blue"]
    tool = ToolDefinition(name="corel_agent_probe", description="Проверка вызова инструмента.",
        input_schema={"type": "object", "properties": {"ok": {"type": "boolean", "const": True},
            "pixel_color": {"type": "string", "enum": colors}},
            "required": ["ok", "pixel_color"], "additionalProperties": False})
    color = secrets.choice(colors)
    png = io.BytesIO()
    Image.new("RGB", (64, 64), color).save(png, format="PNG")
    image = base64.b64encode(png.getvalue()).decode("ascii")
    completion = await provider.complete([{"role": "user", "content": [
        {"type": "text", "text": "Определи цвет на PNG. Вызови corel_agent_probe один раз. "
                                "Передай ok=true и цвет в pixel_color: red, green или blue."},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64," + image}},
    ]}], [tool])
    if (len(completion.tool_calls) != 1 or completion.tool_calls[0].name != tool.name
            or completion.tool_calls[0].arguments != {"ok": True, "pixel_color": color}):
        raise AgentError("MODEL_CAPABILITIES_REQUIRED",
                         "Модель должна распознать цвет PNG и корректно вызвать инструмент.", 502)


async def check(profile, secret):
    provider = Provider(profile, secret)
    try:
        await probe(provider)
    finally:
        await provider.aclose()


async def check_tools(profile, secret):
    provider = Provider(profile, secret)
    tool = ToolDefinition(name="print_hub_probe", description="Проверка вызова инструмента.",
        input_schema={"type": "object", "required": ["ok"], "additionalProperties": False,
                      "properties": {"ok": {"type": "boolean", "const": True}}})
    try:
        completion = await provider.complete([{"role": "user", "content":
            "Вызови инструмент print_hub_probe один раз с аргументом ok=true."}], [tool])
        if (len(completion.tool_calls) != 1
                or completion.tool_calls[0].name != tool.name
                or completion.tool_calls[0].arguments != {"ok": True}):
            raise AgentError("MODEL_CAPABILITIES_REQUIRED",
                             "Модель должна вернуть корректный вызов инструмента.", 502)
    finally:
        await provider.aclose()


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    usage = ("Команда проверки: python -m corel_agent.provider_probe API_URL МОДЕЛЬ "
             "[--max] [--lan-http] [--no-stream]")
    if args in (["-h"], ["--help"]):
        print(usage)
        return 0
    if len(args) < 2 or set(args[2:]) - {"--max", "--lan-http", "--no-stream"}:
        print(usage, file=sys.stderr)
        return 2
    try:
        url, model = args[:2]
        profile = ProfileSnapshot(id=new_id(), name="Проверка API", base_url=url, model=model,
                                  reasoning_effort="max" if "--max" in args[2:] else None,
                                  allow_lan_http="--lan-http" in args[2:],
                                  stream_responses="--no-stream" not in args[2:])
        if not sys.stdin.isatty():
            print("Запустите проверку в интерактивном терминале для скрытого ввода ключа.",
                  file=sys.stderr)
            return 2
        with warnings.catch_warnings():
            warnings.simplefilter("error", GetPassWarning)
            value = getpass("API-ключ (ввод скрыт, для API без ключа нажмите Enter): ").strip()
        if len(value) > 4096 or any(not 32 <= ord(char) <= 126 for char in value):
            print("Введите корректный API-ключ без управляющих символов.", file=sys.stderr)
            return 2
        asyncio.run(check(profile, SecretStr(value)))
    except ValidationError:
        print("Проверьте базовый HTTP(S)-адрес API и идентификатор модели.", file=sys.stderr)
        return 2
    except AgentError as error:
        print(str(error), file=sys.stderr)
        return 1
    except GetPassWarning:
        print("Терминал не поддерживает скрытый ввод ключа.", file=sys.stderr)
        return 2
    except (EOFError, KeyboardInterrupt):
        print("Проверка отменена.", file=sys.stderr)
        return 1
    print("API отвечает. Модель распознала PNG и вернула корректный вызов инструмента.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
