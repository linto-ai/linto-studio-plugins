"""Status announced on translator/out/<name>/status, and the variables behind it."""

import importlib
import json

import pytest

from translator import config
from translator.mqtt_handler import MqttHandler


def handler(**kwargs):
    return MqttHandler("localhost", 1883, "gemma-l40s", ["en", "fr"], None, **kwargs)


@pytest.fixture
def reload_config(monkeypatch):
    def load(**env):
        for key in ("TRANSLATOR_TYPE", "TRANSLATOR_LANGUAGES", "TRANSLATOR_CAPACITY"):
            monkeypatch.delenv(key, raising=False)
        monkeypatch.setenv("TRANSLATOR_NAME", "gemma-l40s")
        for key, value in env.items():
            monkeypatch.setenv(key, value)
        return importlib.reload(config)

    yield load
    monkeypatch.undo()
    importlib.reload(config)


class TestStatusPayload:
    def test_online_status(self):
        status = json.loads(handler(translator_type="gemma", capacity=16).online_payload)
        assert status == {
            "name": "gemma-l40s",
            "type": "gemma",
            "languages": ["en", "fr"],
            "capacity": 16,
            "online": True,
        }

    def test_type_defaults_to_name_and_capacity_is_omitted(self):
        status = json.loads(handler().online_payload)
        assert status == {"name": "gemma-l40s", "type": "gemma-l40s", "languages": ["en", "fr"], "online": True}

    def test_offline_status_is_unchanged(self):
        assert json.loads(handler(translator_type="gemma").offline_payload) == {
            "name": "gemma-l40s",
            "languages": [],
            "online": False,
        }


class TestVariables:
    def test_defaults(self, reload_config):
        cfg = reload_config()
        assert cfg.TRANSLATOR_TYPE == "gemma-l40s"
        assert cfg.TRANSLATOR_LANGUAGES == cfg.EU_LANGUAGES
        assert len(cfg.TRANSLATOR_LANGUAGES) == 24
        assert cfg.TRANSLATOR_CAPACITY is None

    def test_values(self, reload_config):
        cfg = reload_config(
            TRANSLATOR_TYPE="gemma", TRANSLATOR_LANGUAGES=" en, fr ,de,", TRANSLATOR_CAPACITY="16"
        )
        assert cfg.TRANSLATOR_TYPE == "gemma"
        assert cfg.TRANSLATOR_LANGUAGES == ["en", "fr", "de"]
        assert cfg.TRANSLATOR_CAPACITY == 16

    @pytest.mark.parametrize("value", ["0", "-2", "1.5", "many"])
    def test_invalid_capacity_stops_the_service(self, reload_config, value):
        with pytest.raises(SystemExit):
            reload_config(TRANSLATOR_CAPACITY=value)
