"""Подсказки Print Hub по обезличенным данным, без доступа к инструментам CorelDRAW."""

import asyncio
import json
import os
import sys
from pathlib import Path

from .contracts import AgentError, ToolDefinition
from .provider import Provider
from .settings import Settings


async def suggest(positions):
    settings = Settings(Path(os.environ["LOCALAPPDATA"]) / "CorelDrawAgent")
    profiles = await settings.list_profiles()
    if not profiles:
        raise AgentError("PROFILE_NOT_FOUND", "Профиль модели не настроен.")
    frozen = await settings.freeze(profiles[0].id)
    provider = Provider(frozen.profile, frozen.secret)
    fields = {
        "positionId": {"type": "string"},
        "quantity": {"type": "integer", "minimum": 1, "maximum": 999999999},
        "material": {"type": "string", "maxLength": 120},
        "cut": {"enum": ["yes", "no"]},
    }
    tool = ToolDefinition(name="print_hub_suggestions", description="Сопоставить техпометки с вопросами.",
        input_schema={"type": "object", "required": ["suggestions"], "additionalProperties": False,
                      "properties": {"suggestions": {"type": "array", "maxItems": len(positions),
                          "items": {"type": "object", "properties": fields,
                                    "required": ["positionId"], "additionalProperties": False}}}})
    try:
        result = await provider.complete([
            {"role": "system", "content": "Ты сверяешь открытые поля заказа печати. Для каждой позиции "
             "проверь кандидатов в hints и заполни только поля из questions, если значение однозначно. "
             "Бери значение дословно из его списка кандидатов. При отсутствии подсказки или конфликте "
             "пропусти поле. Не угадывай значения по габаритам и не считай цену. Верни результат только "
             "одним вызовом print_hub_suggestions. Если данных нет, верни пустой список."},
            {"role": "user", "content": json.dumps(positions, ensure_ascii=False)},
        ], [tool])
        if len(result.tool_calls) != 1:
            raise AgentError("MODEL_RESPONSE_INVALID", "Модель не вернула список подсказок.")
        return result.tool_calls[0].arguments["suggestions"]
    finally:
        await provider.aclose()


if __name__ == "__main__":
    try:
        data = json.loads(sys.stdin.buffer.read(65537))
        if not isinstance(data, list) or not 1 <= len(data) <= 64:
            raise ValueError
        print(json.dumps(asyncio.run(suggest(data)), ensure_ascii=True))
    except (AgentError, OSError, ValueError, TimeoutError):
        sys.exit(1)
