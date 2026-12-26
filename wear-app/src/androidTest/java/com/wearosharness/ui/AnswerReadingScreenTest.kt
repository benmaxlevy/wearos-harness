package com.wearosharness.ui

import android.graphics.Bitmap
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.click
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performRotaryScrollInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import androidx.compose.ui.test.swipeUp
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.test.platform.app.InstrumentationRegistry
import com.wearosharness.network.CaptureActionDto
import com.wearosharness.network.ConversationTurn
import com.wearosharness.network.McpActionDto
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import java.io.File
import java.io.FileOutputStream

@OptIn(ExperimentalTestApi::class)
class AnswerReadingScreenTest {
    @get:Rule val compose = createComposeRule()

    private val calendarQuestion = "What’s on my calendar tomorrow?"
    private val calendarAnswer = "You have two meetings tomorrow. The first starts at 10 AM."
    private val coffeeQuestion = "Where can I grab decaf nearby?"
    private val coffeeAnswer =
        "Blue Bottle closes at 6 PM and serves your usual decaf oat latte. " +
            "If you’re leaving work at 5:30, you’ll have time to stop by. " +
            "The café is a ten-minute walk from your office."

    private fun answer(
        text: String,
        transcript: String? = null,
        clientCaptureId: String = "fixture",
        searchUsed: Boolean = false,
        searchSourceCount: Int? = null,
        memoryRecallCount: Int? = null,
        actionSummary: String? = null,
        outcome: String? = null,
        errorCode: String? = null,
        fromHistory: Boolean = false,
        historyTurns: List<ConversationTurn> = emptyList(),
    ) = CaptureState.Answer(
        clientCaptureId = clientCaptureId,
        captureId = "$clientCaptureId-server",
        text = text,
        searchUsed = searchUsed,
        actionSummary = actionSummary,
        fromHistory = fromHistory,
        historyTurns = historyTurns,
        searchSourceCount = searchSourceCount,
        memoryRecallCount = memoryRecallCount,
        outcome = outcome,
        transcript = transcript,
        errorCode = errorCode,
    )

    private fun textLayout(tag: String): TextLayoutResult {
        val layouts = mutableListOf<TextLayoutResult>()
        val action = compose.onNodeWithTag(tag).fetchSemanticsNode().config[SemanticsActions.GetTextLayoutResult]
        assertTrue("Expected GetTextLayoutResult for $tag", action.action!!.invoke(layouts))
        return layouts.single()
    }

    private fun centerLineScreenY(tag: String, viewportCenterY: Float): Pair<Int, Float> {
        val node = compose.onNodeWithTag(tag).fetchSemanticsNode()
        val top = node.positionInRoot.y
        val layout = textLayout(tag)
        val line = layout.getLineForVerticalPosition((viewportCenterY - top).coerceIn(0f, layout.size.height.toFloat()))
        return layout.getLineStart(line) to (top + layout.getLineTop(line))
    }

    private fun lineScreenY(tag: String, charOffset: Int): Float {
        val node = compose.onNodeWithTag(tag).fetchSemanticsNode()
        val layout = textLayout(tag)
        val line = layout.getLineForOffset(charOffset.coerceIn(0, layout.layoutInput.text.length))
        return node.positionInRoot.y + layout.getLineTop(line)
    }

    private fun saveScreenshot(name: String) {
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        val dir = File(ctx.getExternalFilesDir(null) ?: ctx.filesDir, "wave24_screenshots").apply { mkdirs() }
        val file = File(dir, "$name.png")
        val bitmap = compose.onRoot().captureToImage().asAndroidBitmap()
        FileOutputStream(file).use { out -> bitmap.compress(Bitmap.CompressFormat.PNG, 100, out) }
    }

    @Test
    fun calendarQuestionAndAnswerAppearWithReply() {
        lateinit var reading: AnswerReadingState
        compose.setContent {
            WearHarnessTheme {
                reading = rememberAnswerReadingState("fixture", finished = true)
                Box(Modifier.size(240.dp)) {
                    AnswerReadingScreen(null, answer(calendarAnswer, calendarQuestion), reading, {}, {})
                }
            }
        }
        compose.onNodeWithTag("answer_question").assertIsDisplayed()
        compose.onNodeWithTag("answer_text").assertIsDisplayed()
        compose.onNodeWithContentDescription("Reply").assertIsDisplayed()
        assertEquals(1, compose.onAllNodesWithContentDescription("Back").fetchSemanticsNodes().size)
        saveScreenshot("01_calendar_opening_240dp")
        val questionLayout = textLayout("answer_question")
        val answerLayout = textLayout("answer_text")
        compose.onNodeWithTag("answer_indicator").assertDoesNotExist()
        assertEquals(2, questionLayout.lineCount)
        assertEquals(3, answerLayout.lineCount)
        compose.runOnIdle { assertEquals(0, reading.scroll.maxValue) }
    }

    @Test
    fun blankQuestionIsOmittedAndShortReplyIsCenteredWithoutTextOnlyMode() {
        lateinit var reading: AnswerReadingState
        compose.setContent {
            WearHarnessTheme {
                reading = rememberAnswerReadingState("short", finished = true)
                Box(Modifier.size(240.dp)) {
                    AnswerReadingScreen(null, answer("All set.", transcript = "   "), reading, {}, {})
                }
            }
        }
        compose.onNodeWithTag("answer_question").assertDoesNotExist()
        compose.onNodeWithTag("answer_indicator").assertDoesNotExist()
        saveScreenshot("02_short_reply_240dp")
        compose.onNodeWithTag("answer_viewport").performTouchInput { swipeUp(durationMillis = 300) }
        compose.runOnIdle { assertTrue(reading.controlsVisible) }
        compose.onNodeWithContentDescription("Reply").assertIsDisplayed()
    }

    @Test
    fun streamingLiveDotCenteredAndKeepsManualPositionAcrossDeltaAndTranscriptCorrection() {
        var text by mutableStateOf(coffeeAnswer.repeat(3))
        var transcript by mutableStateOf("Calendar?")
        var completed by mutableStateOf(false)
        lateinit var reading: AnswerReadingState
        compose.setContent {
            WearHarnessTheme {
                reading = rememberAnswerReadingState("stream-fix", finished = completed)
                Box(Modifier.size(240.dp)) {
                    AnswerReadingScreen(
                        streaming = if (completed) null else CaptureState.StreamingAnswer("stream-fix", text, transcript),
                        answer = if (completed) answer(text, transcript, clientCaptureId = "stream-fix") else null,
                        reading = reading, onBack = {}, onAction = {},
                    )
                }
            }
        }
        compose.waitUntil(timeoutMillis = 5_000) {
            reading.scroll.maxValue > 0 && reading.scroll.value >= reading.scroll.maxValue - 1
        }
        val dotBounds = compose.onNodeWithContentDescription("Streaming answer").fetchSemanticsNode().boundsInRoot
        val density = compose.density.density
        val dotCenterXDp = (dotBounds.left + dotBounds.right) / 2f / density
        val dotCenterYDp = (dotBounds.top + dotBounds.bottom) / 2f / density
        assertEquals("Live dot center X", 156f, dotCenterXDp, 1.5f)
        assertEquals("Live dot center Y", 34f, dotCenterYDp, 1.5f)
        compose.onNodeWithContentDescription("Stop response").assertIsDisplayed()
        saveScreenshot("03_streaming_live_240dp")

        compose.onNodeWithTag("answer_viewport").performTouchInput { swipeDown(durationMillis = 300) }
        compose.runOnIdle { assertFalse(reading.following) }
        compose.runOnIdle { assertTrue(reading.controlsVisible) }
        val viewportBounds = compose.onNodeWithTag("answer_viewport").fetchSemanticsNode().boundsInRoot
        val viewportCenterY = (viewportBounds.top + viewportBounds.bottom) / 2f
        val (anchorOffset, beforeY) = centerLineScreenY("answer_text", viewportCenterY)

        compose.runOnIdle { text += " Another detail." }
        compose.waitForIdle()
        assertEquals("Delta drift", beforeY, lineScreenY("answer_text", anchorOffset), 1f)
        assertTrue(reading.controlsVisible)

        compose.runOnIdle {
            transcript = calendarQuestion
            completed = true
        }
        compose.waitForIdle()
        assertEquals("Completion+transcript drift", beforeY, lineScreenY("answer_text", anchorOffset), 1f)
        compose.onNodeWithContentDescription("Reply").assertIsDisplayed()
        assertTrue(reading.controlsVisible)
    }

    @Test
    fun coffeeAnswerTextOnlyTransitionTimingAndCenterLineAnchor() {
        compose.mainClock.autoAdvance = false
        lateinit var reading: AnswerReadingState
        var replyClicks = 0
        compose.setContent {
            WearHarnessTheme {
                reading = rememberAnswerReadingState("coffee", finished = true)
                Box(Modifier.size(240.dp)) {
                    AnswerReadingScreen(
                        streaming = null,
                        answer = answer(coffeeAnswer, coffeeQuestion, clientCaptureId = "coffee"),
                        reading = reading,
                        onBack = {},
                        onAction = { replyClicks++ },
                    )
                }
            }
        }
        compose.mainClock.advanceTimeBy(100)
        compose.waitForIdle()
        compose.onNodeWithTag("answer_indicator").assertExists()
        saveScreenshot("04_coffee_rest_240dp")

        // Scroll mid-answer and hold finger down so text-only mode stays active
        compose.onNodeWithTag("answer_viewport").performTouchInput {
            down(center)
            moveBy(Offset(0f, -90f))
            advanceEventTime(200)
        }
        compose.waitForIdle()
        assertFalse(reading.controlsVisible)
        repeat(12) { compose.mainClock.advanceTimeByFrame() }
        compose.waitForIdle()
        assertEquals(0f, reading.controlsAlpha, 0.05f)
        compose.onNodeWithContentDescription("Reply").assertIsNotEnabled()
        saveScreenshot("05_coffee_text_only_240dp")

        val viewportBounds = compose.onNodeWithTag("answer_viewport").fetchSemanticsNode().boundsInRoot
        val viewportCenterY = (viewportBounds.top + viewportBounds.bottom) / 2f
        val lineCountHidden = textLayout("answer_text").lineCount

        // Lift finger: remains hidden before 500ms idle (account for touch-up frame step)
        compose.onNodeWithTag("answer_viewport").performTouchInput { up() }
        compose.mainClock.advanceTimeBy(450)
        compose.waitForIdle()
        assertFalse(reading.controlsVisible)

        // Renewed scroll restarts countdown
        compose.onNodeWithTag("answer_viewport").performTouchInput {
            down(center)
            moveBy(Offset(0f, -20f))
            up()
        }
        compose.mainClock.advanceTimeBy(450)
        compose.waitForIdle()
        assertFalse(reading.controlsVisible)

        // Capture center line immediately before restore begins
        val (anchorOffset, beforeY) = centerLineScreenY("answer_text", viewportCenterY)

        // Trigger restore past 500ms, sample midpoint of 150ms fade
        compose.mainClock.advanceTimeBy(80)
        compose.waitForIdle()
        assertTrue(reading.controlsVisible)
        compose.mainClock.advanceTimeBy(75)
        compose.waitForIdle()
        assertEquals("Mid-fade anchor drift", beforeY, lineScreenY("answer_text", anchorOffset), 1f)
        assertEquals(lineCountHidden, textLayout("answer_text").lineCount)

        // Complete fade
        repeat(10) { compose.mainClock.advanceTimeByFrame() }
        compose.waitForIdle()
        assertEquals(1f, reading.controlsAlpha, 0.01f)
        assertEquals("Restored anchor drift", beforeY, lineScreenY("answer_text", anchorOffset), 1f)
        saveScreenshot("06_coffee_restored_240dp")

        // Tap while hidden restores controls and consumes tap; second tap triggers Reply
        compose.onNodeWithTag("answer_viewport").performTouchInput {
            down(center)
            moveBy(Offset(0f, -30f))
            up()
        }
        repeat(12) { compose.mainClock.advanceTimeByFrame() }
        compose.waitForIdle()
        assertFalse(reading.controlsVisible)
        compose.onNodeWithContentDescription("Reply").performClick()
        assertEquals(0, replyClicks)
        compose.onRoot().performTouchInput { click(center) }
        repeat(12) { compose.mainClock.advanceTimeByFrame() }
        compose.waitForIdle()
        assertTrue(reading.controlsVisible)
        assertEquals(0, replyClicks)
        compose.onNodeWithContentDescription("Reply").performClick()
        assertEquals(1, replyClicks)
    }

    @Test
    fun rotaryMovementScrollsLongAnswer() {
        lateinit var reading: AnswerReadingState
        compose.setContent {
            WearHarnessTheme {
                reading = rememberAnswerReadingState("rotary", finished = true)
                Box(Modifier.size(240.dp)) {
                    AnswerReadingScreen(null, answer(coffeeAnswer, coffeeQuestion, clientCaptureId = "rotary"), reading, {}, {})
                }
            }
        }
        compose.onNodeWithTag("answer_viewport").performRotaryScrollInput {
            rotateToScrollVertically(40f)
        }
        compose.waitUntil(timeoutMillis = 2_000) { reading.scroll.value > 0 }
        compose.runOnIdle { assertTrue(reading.scroll.value > 0) }
    }

    @Test
    fun badgesMixedOutcomesAndHistoryThreadRenderProperly() {
        val turns = listOf(
            ConversationTurn(
                clientCaptureId = "c2",
                question = "Did you add the milk reminder?",
                answer = null,
                createdAt = "2026-12-26T00:00:00Z",
                actions = emptyList(),
                searchUsed = true,
                searchSourceCount = 3,
                captureId = "t2",
                errorCode = "write_outcome_unknown",
                outcome = "stopped",
                confirmedActionCount = 1,
                memoryRecallCount = 2,
            ),
            ConversationTurn(
                clientCaptureId = "c1",
                question = "Plan my evening",
                answer = "Added a task and checked the weather.",
                createdAt = "2026-12-25T23:55:00Z",
                actions = listOf(
                    CaptureActionDto(
                        domain = "tasks",
                        op = "create",
                        title = "Buy milk",
                        externalId = "task-1",
                        backend = "google_tasks",
                        detail = "Added",
                    ),
                ),
                searchUsed = true,
                searchSourceCount = 2,
                mcpActions = listOf(
                    McpActionDto(
                        invocationId = "inv-1",
                        connectionId = "conn-1",
                        connectionName = "Calendar",
                        toolName = "create_event",
                        isReadOnly = false,
                        isError = false,
                        summary = "Dinner",
                        truncated = false,
                    ),
                ),
                captureId = "t1",
                outcome = "answered",
                memoryRecallCount = 1,
            ),
        )
        compose.setContent {
            WearHarnessTheme {
                val reading = rememberAnswerReadingState("hist", finished = true)
                Box(Modifier.size(240.dp)) {
                    AnswerReadingScreen(
                        streaming = null,
                        answer = answer(
                            text = STOPPED_DISPLAY_SUMMARY,
                            transcript = turns.first().question,
                            clientCaptureId = "hist",
                            searchUsed = true,
                            searchSourceCount = 3,
                            memoryRecallCount = 2,
                            fromHistory = true,
                            historyTurns = turns,
                        ),
                        reading = reading,
                        onBack = {},
                        onAction = {},
                    )
                }
            }
        }
        assertEquals(2, compose.onAllNodesWithContentDescription("Memories used").fetchSemanticsNodes().size)
        assertEquals(2, compose.onAllNodesWithContentDescription("Web search used").fetchSemanticsNodes().size)
        compose.onNodeWithText(STOPPED_DISPLAY_SUMMARY).assertIsDisplayed()
        compose.onNodeWithText("Outcome unknown").assertIsDisplayed()
        saveScreenshot("07_history_badges_mixed_240dp")
    }

    @Test
    fun largeFontScaleAndSmallViewportKeepLastLineAndReplyReachable() {
        lateinit var reading: AnswerReadingState
        compose.setContent {
            val baseDensity = LocalDensity.current
            CompositionLocalProvider(LocalDensity provides Density(baseDensity.density, fontScale = 1.4f)) {
                WearHarnessTheme {
                    reading = rememberAnswerReadingState("large-font", finished = true)
                    Box(Modifier.size(192.dp)) {
                        AnswerReadingScreen(
                            null,
                            answer(coffeeAnswer, coffeeQuestion, clientCaptureId = "large-font"),
                            reading, {}, {},
                        )
                    }
                }
            }
        }
        compose.onNodeWithTag("answer_indicator").assertExists()
        compose.onNodeWithContentDescription("Reply").assertIsDisplayed()
        saveScreenshot("08_large_font_192dp")
        val trace = mutableListOf<Int>()
        repeat(6) {
            compose.onNodeWithTag("answer_viewport").performTouchInput {
                down(Offset(centerX, centerY + 40f))
                moveBy(Offset(0f, -140f), delayMillis = 200)
                up()
            }
            compose.waitForIdle()
            trace += reading.scroll.value
        }
        compose.runOnIdle {
            assertTrue(
                "Expected bottom reachable (val=${reading.scroll.value}, max=${reading.scroll.maxValue}, trace=$trace)",
                reading.scroll.value >= reading.scroll.maxValue - 1,
            )
        }
    }

    @Test
    fun captureReplacementResetsScrollAndAutoFollow() {
        var captureId by mutableStateOf("cap-1")
        lateinit var reading: AnswerReadingState
        compose.setContent {
            WearHarnessTheme {
                reading = rememberAnswerReadingState(captureId, finished = false)
                Box(Modifier.size(240.dp)) {
                    AnswerReadingScreen(
                        streaming = CaptureState.StreamingAnswer(captureId, coffeeAnswer.repeat(3), coffeeQuestion),
                        answer = null,
                        reading = reading,
                        onBack = {},
                        onAction = {},
                    )
                }
            }
        }
        compose.waitUntil(timeoutMillis = 5_000) { reading.scroll.maxValue > 0 && reading.scroll.value > 0 }
        compose.onNodeWithTag("answer_viewport").performTouchInput { swipeDown(durationMillis = 250) }
        compose.runOnIdle { assertFalse(reading.following) }
        compose.runOnIdle { captureId = "cap-2" }
        compose.waitForIdle()
        compose.runOnIdle { assertTrue(reading.following) }
    }

    @Test
    fun reproControlsAutoRestoreAfterFlingInterruptedFlingAndRotary() {
        lateinit var reading: AnswerReadingState
        compose.setContent {
            WearHarnessTheme {
                reading = rememberAnswerReadingState("repro-restore", finished = true)
                Box(Modifier.size(240.dp)) {
                    AnswerReadingScreen(
                        streaming = null,
                        answer = answer(coffeeAnswer.repeat(6), coffeeQuestion, clientCaptureId = "repro-restore"),
                        reading = reading,
                        onBack = {},
                        onAction = {},
                    )
                }
            }
        }
        compose.waitForIdle()
        // 1. Real fast fling interrupted IMMEDIATELY mid-flight by another drag, then lift!
        compose.mainClock.autoAdvance = false
        compose.onNodeWithTag("answer_viewport").performTouchInput {
            swipeUp(startY = centerY + 80f, endY = centerY - 80f, durationMillis = 40)
        }
        compose.mainClock.advanceTimeBy(32)
        compose.waitForIdle()
        compose.onNodeWithTag("answer_viewport").performTouchInput {
            down(center)
            moveBy(Offset(0f, -30f), delayMillis = 60)
            up()
        }
        compose.waitForIdle()
        // Advance virtual clock past any fling settle + 500ms idle countdown + 150ms fade
        repeat(20) {
            compose.mainClock.advanceTimeBy(100)
            compose.waitForIdle()
        }
        val state = "visible=${reading.controlsVisible} alpha=${reading.controlsAlpha} " +
            "fingerDown=${reading.fingerDown} userFlingActive=${reading.userFlingActive} " +
            "inProgress=${reading.scroll.isScrollInProgress} val=${reading.scroll.value}/${reading.scroll.maxValue}"
        assertTrue("Controls stuck hidden after interrupted fling! $state", reading.controlsVisible)
        assertEquals("Controls alpha did not return to 1.0! $state", 1f, reading.controlsAlpha, 0.01f)

        // 2. Real fast fling with zero interruption -> auto-restores!
        compose.onNodeWithTag("answer_viewport").performTouchInput {
            swipeUp(startY = centerY + 80f, endY = centerY - 80f, durationMillis = 40)
        }
        compose.waitForIdle()
        repeat(25) {
            compose.mainClock.advanceTimeBy(100)
            compose.waitForIdle()
        }
        assertTrue("Controls stuck hidden after normal fling!", reading.controlsVisible)

        // 3. Rotary scroll -> auto-restores!
        compose.onNodeWithTag("answer_viewport").performRotaryScrollInput {
            rotateToScrollVertically(80f)
        }
        compose.waitForIdle()
        assertFalse(reading.controlsVisible)
        repeat(10) {
            compose.mainClock.advanceTimeBy(100)
            compose.waitForIdle()
        }
        assertTrue("Controls stuck hidden after rotary scroll!", reading.controlsVisible)

        // 4. Tap directly INSIDE scrollable text while hidden restores controls immediately!
        compose.onNodeWithTag("answer_viewport").performTouchInput {
            down(center)
            moveBy(Offset(0f, -30f), delayMillis = 60)
            up()
        }
        compose.waitForIdle()
        assertFalse(reading.controlsVisible)
        compose.onNodeWithTag("answer_text").performTouchInput { click(center) }
        compose.waitForIdle()
        assertTrue("Tap inside answer_text failed to restore controls!", reading.controlsVisible)
    }
}
