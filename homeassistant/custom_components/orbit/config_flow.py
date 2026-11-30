"""Set up ORBIT: finds the ORBIT App automatically, or asks for its address and access token."""
import json
import os

import voluptuous as vol
from homeassistant import config_entries

DOMAIN = "orbit"
CONNECTION = os.path.join(os.path.dirname(__file__), "connection.json")


def _found():
    try:
        with open(CONNECTION, encoding="utf-8") as f:
            data = json.load(f)
        return data if data.get("url") and data.get("token") else None
    except (OSError, ValueError):
        return None


class OrbitConfigFlow(config_entries.ConfigFlow, domain=DOMAIN):
    VERSION = 1

    async def async_step_user(self, user_input=None):
        await self.async_set_unique_id(DOMAIN)
        self._abort_if_unique_id_configured()
        found = await self.hass.async_add_executor_job(_found)
        if found and user_input is None:
            return self.async_create_entry(title="ORBIT", data=found)
        if user_input is not None:
            return self.async_create_entry(title="ORBIT", data={"url": user_input["url"].rstrip("/"), "token": user_input["token"]})
        return self.async_show_form(
            step_id="user",
            data_schema=vol.Schema({vol.Required("url", default="http://homeassistant.local:7777"): str, vol.Required("token"): str}),
        )
