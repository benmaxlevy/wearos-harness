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

    @Test fun mapsStoppedTurnWithAndWithoutTranscriptActionsAndUnknownError() {
        val action = com.wearosharness.network.CaptureActionDto("tasks", "create", "Milk", "t1", "tasks", "Tasks")
        val noTranscript = ConversationTurn("c1", "", null, "1", emptyList(), false, captureId = "srv-1", outcome = "stopped")
        val mappedEmpty = historyAnswer(ConversationDetail("conv", "Stopped", listOf(noTranscript)))!!
        assertEquals("You stopped this response.", mappedEmpty.text)
        assertNull(mappedEmpty.transcript)
        assertEquals("stopped", mappedEmpty.outcome)
        assertNull(mappedEmpty.actionSummary)

        val withActionAndUnknown = ConversationTurn(
            "c2", "Add milk", null, "2", listOf(action), false,
            captureId = "srv-2", errorCode = "write_outcome_unknown", outcome = "stopped", confirmedActionCount = 1,
        )
        val mappedRich = historyAnswer(ConversationDetail("conv", "Stopped", listOf(noTranscript, withActionAndUnknown)))!!
        assertEquals("You stopped this response.", mappedRich.text)
        assertEquals("Add milk", mappedRich.transcript)
        assertEquals("Milk", mappedRich.actionSummary)
        assertEquals("write_outcome_unknown", mappedRich.errorCode)
        assertEquals(1, mappedRich.confirmedActionCount)
        assertEquals(listOf("c2", "c1"), mappedRich.historyTurns.map { it.clientCaptureId })
    }
}
