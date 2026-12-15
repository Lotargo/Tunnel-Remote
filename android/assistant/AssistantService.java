package dev.tunnelremote.assistant;

import android.service.voice.VoiceInteractionService;
import android.service.voice.VoiceInteractionSession;

public final class AssistantService extends VoiceInteractionService {
    @Override public void onReady() {
        super.onReady();
        setDisabledShowContext(VoiceInteractionSession.SHOW_WITH_SCREENSHOT);
    }
}
