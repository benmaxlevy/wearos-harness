package com.wearosharness

import com.wearosharness.network.ConversationDetail
import com.wearosharness.network.ConversationTurn
import com.wearosharness.ui.CaptureState
import com.wearosharness.ui.historyAnswer
import org.junit.Assert.*
import org.junit.Test

class HistoryAnswerMapperTest {
    @Test fun mapsNewestTurnAndKeepsReverseChronologicalHistory() {
        val old = ConversationTurn("old", "q1", "a1", "1", emptyList(), false)
        val latest = ConversationTurn("new", "q2", null, "2", emptyList(), true, searchSourceCount = 3, captureId = "cap", outcome = "ok", confirmedActionCount = 1)
        val answer = historyAnswer(ConversationDetail("conv", "title", listOf(old, latest)))!!
        assertEquals("new", answer.clientCaptureId)
        assertEquals("cap", answer.captureId)
        assertEquals("", answer.text)
        assertTrue(answer.fromHistory)
        assertEquals("conv", answer.conversationId)
        assertEquals(listOf("new", "old"), answer.historyTurns.map { it.clientCaptureId })
        assertEquals(3, answer.searchSourceCount)
    }

    @Test fun emptyConversationHasNoAnswer() {
        assertNull(historyAnswer(ConversationDetail("conv", "title", emptyList())))
    }
}
