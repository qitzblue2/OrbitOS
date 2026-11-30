"""ORBIT as a Home Assistant conversation agent: Assist, voice satellites and the app talk to ORBIT."""
import aiohttp
from homeassistant.components import conversation
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import MATCH_ALL
from homeassistant.core import HomeAssistant
from homeassistant.helpers import intent
from homeassistant.helpers.aiohttp_client import async_get_clientsession


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry, async_add_entities) -> None:
    async_add_entities([OrbitAgent(entry)])


class OrbitAgent(conversation.ConversationEntity):
    _attr_has_entity_name = True
    _attr_name = "ORBIT"

    def __init__(self, entry: ConfigEntry) -> None:
        self.entry = entry
        self._attr_unique_id = f"{entry.entry_id}_agent"

    @property
    def supported_languages(self):
        return MATCH_ALL

    async def async_process(self, user_input: conversation.ConversationInput) -> conversation.ConversationResult:
        conversation_id = user_input.conversation_id or "assist"
        reply = "I couldn't reach ORBIT. Check that the ORBIT App is running."
        try:
            session = async_get_clientsession(self.hass)
            async with session.post(
                f"{self.entry.data['url']}/api/command",
                json={"text": user_input.text, "sessionId": f"ha-{conversation_id}", "source": "voice"},
                headers={"authorization": f"Bearer {self.entry.data['token']}"},
                timeout=aiohttp.ClientTimeout(total=120),
            ) as resp:
                if resp.status == 200:
                    data = await resp.json()
                    reply = (data.get("reply") or "").strip() or "Done."
                elif resp.status == 401:
                    reply = "ORBIT refused the connection. Remove and add the ORBIT integration again."
        except (aiohttp.ClientError, TimeoutError):
            pass
        response = intent.IntentResponse(language=user_input.language)
        response.async_set_speech(reply)
        return conversation.ConversationResult(response=response, conversation_id=conversation_id)
