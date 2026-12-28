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
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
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
import androidx.compose.ui.test.swipeLeft
import androidx.compose.ui.test.swipeRight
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
        memoryRecallCount: Int? = null,
        sourceCount: Int? = null,
        actionSummary: String? = null,
        outcome: String? = null,
        errorCode: String? = null,
        fromHistory: Boolean = false,
        historyTurns: List<ConversationTurn> = emptyList(),
    ) = CaptureState.Answer(
        clientCaptureId = clientCaptureId,
        captureId = "$clientCaptureId-server",
        text = text,
        actionSummary = actionSummary,
        fromHistory = fromHistory,
        historyTurns = historyTurns,
        memoryRecallCount = memoryRecallCount,
        outcome = outcome,
        transcript = transcript,
        errorCode = errorCode,
        sourceCount = sourceCount,
    )

    private fun textLayout(tag: String): TextLayoutResult {
        val layouts = mutableListOf<TextLayoutResult>()
        val action = compose.onNodeWithTag(tag).fetchSemanticsNode().config[SemanticsActions.GetTextLayoutResult]
        assertTrue("Expected GetTextLayoutResult for $tag", action.action!!.invoke(layouts))
        return layouts.single()
    }

    private fun assertInsideRoundFixture(description: String, bounds: Rect, fixture: Rect) {
        val radius = fixture.width / 2f
        val centerX = fixture.center.x
        val centerY = fixture.center.y
        for (x in listOf(bounds.left, bounds.right)) {
            for (y in listOf(bounds.top, bounds.bottom)) {
                val distance = kotlin.math.hypot(x - centerX, y - centerY)
                assertTrue("$description corner ($x, $y) lies outside the ${fixture.width}px circle (distance=$distance)", distance <= radius + 1f)
            }
        }
    }

    private fun assertBadgeTextFits(text: String) {
        val node = compose.onNodeWithText(text).fetchSemanticsNode()
        val layouts = mutableListOf<TextLayoutResult>()
        val action = node.config[SemanticsActions.GetTextLayoutResult]
        assertTrue("Expected text layout for $text", action.action!!.invoke(layouts))
        val layout = layouts.single()
        assertEquals("$text must stay on one line", 1, layout.lineCount)
        assertFalse("$text must not be clipped horizontally", layout.didOverflowWidth)
        assertFalse("$text must not be clipped vertically", layout.didOverflowHeight)
        assertTrue("$text line exceeds its layout width", layout.getLineRight(0) <= layout.size.width + 1f)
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

    private fun saveScreenshot(name: String): Bitmap {
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        val dir = File(ctx.getExternalFilesDir(null) ?: ctx.filesDir, "wave25_screenshots").apply { mkdirs() }
        val file = File(dir, "$name.png")
        val bitmap = compose.onRoot().captureToImage().asAndroidBitmap()
        FileOutputStream(file).use { out -> bitmap.compress(Bitmap.CompressFormat.PNG, 100, out) }
        return bitmap
    }

    private fun pixelLuma(bitmap: Bitmap, xDp: Float, yDp: Float): Int {
        val d = compose.density.density
        val x = (xDp * d).toInt().coerceIn(0, bitmap.width - 1)
        val y = (yDp * d).toInt().coerceIn(0, bitmap.height - 1)
        val px = bitmap.getPixel(x, y)
        val r = (px shr 16) and 0xFF
        val g = (px shr 8) and 0xFF
        val b = px and 0xFF
        return maxOf(r, g, b)
    }

    private fun indicatorSampleLuma(bitmap: Bitmap, geo: CircularViewportGeometry, angleDeg: Float): Int {
        val rad = Math.toRadians(angleDeg.toDouble())
        val cx = geo.centerDp + geo.indicatorRadiusDp * kotlin.math.cos(rad).toFloat()
        val cy = geo.centerDp + geo.indicatorRadiusDp * kotlin.math.sin(rad).toFloat()
        return pixelLuma(bitmap, cx, cy)
    }

    private fun hasVisiblePixelInBand(
        bitmap: Bitmap,
        minXDp: Float,
        maxXDp: Float,
        minYDp: Float,
        maxYDp: Float,
        threshold: Int = 20,
    ): Boolean {
        val d = compose.density.density
        val x0 = (minXDp * d).toInt().coerceIn(0, bitmap.width - 1)
        val x1 = (maxXDp * d).toInt().coerceIn(0, bitmap.width - 1)
        val y0 = (minYDp * d).toInt().coerceIn(0, bitmap.height - 1)
        val y1 = (maxYDp * d).toInt().coerceIn(0, bitmap.height - 1)
        // Exclude the anti-aliased rim of the round emulator from text detection.
        val radius = minOf(bitmap.width, bitmap.height) / 2f - 2f * d
        for (y in y0..y1) {
            for (x in x0..x1) {
                val dx = x - bitmap.width / 2f
                val dy = y - bitmap.height / 2f
                if (dx * dx + dy * dy > radius * radius) continue
                val px = bitmap.getPixel(x, y)
                if (maxOf((px shr 16) and 0xFF, (px shr 8) and 0xFF, px and 0xFF) >= threshold) return true
            }
        }
        return false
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
        val hiddenBitmap = saveScreenshot("05_coffee_text_only_240dp")
        val geo240 = CircularViewportGeometry.forDisplay(240f)
        // Curved indicator stays visible at 3 o'clock while controls are hidden
        val midIndicatorLuma = indicatorSampleLuma(hiddenBitmap, geo240, 0f)
        assertTrue("Expected curved indicator visible while controls hidden (luma=$midIndicatorLuma)", midIndicatorLuma >= 30)
        // Text extends into the circular region outside compact viewport [65, 170]
        assertTrue(
            "Expected text visible above y=65 in full-screen reading",
            hasVisiblePixelInBand(hiddenBitmap, 40f, 200f, 32f, 62f),
        )
        assertTrue(
            "Expected text visible below y=170 in full-screen reading",
            hasVisiblePixelInBand(hiddenBitmap, 40f, 200f, 173f, 205f),
        )
        // Outside display circle remains black (no corner leak)
        assertEquals(0, pixelLuma(hiddenBitmap, 10f, 10f))
        assertEquals(0, pixelLuma(hiddenBitmap, 230f, 230f))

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
        val restoredBitmap = saveScreenshot("06_coffee_restored_240dp")
        // Outside compact viewport [65, 170] in text column edges stays clipped when controls restored
        assertFalse(
            "Expected text hidden in left band above y=65 after restore",
            hasVisiblePixelInBand(restoredBitmap, 36f, 80f, 25f, 62f),
        )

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

    @Test
    fun longUrlsWrapWithoutHorizontalScrollAndThumbTracksBothLimits() {
        compose.mainClock.autoAdvance = false
        val longUrl = "https://very-long-subdomain.example.com/calendar/events/2026/12/26/morning-standup-with-team?ref=wearosharness&token=abcdef1234567890"
        val unbroken = "SUPERCALIFRAGILISTICEXPIALIDOCIOUS_UNBROKEN_TOKEN_1234567890"
        val body = "Check $longUrl and code $unbroken before leaving today. $coffeeAnswer"
        lateinit var reading: AnswerReadingState
        compose.setContent {
            WearHarnessTheme {
                reading = rememberAnswerReadingState("long-url", finished = true)
                Box(Modifier.size(240.dp)) {
                    AnswerReadingScreen(null, answer(body, "Link?", clientCaptureId = "long-url"), reading, {}, {})
                }
            }
        }
        compose.mainClock.advanceTimeBy(100)
        compose.waitForIdle()
        val geo = CircularViewportGeometry.forDisplay(240f)
        val colWidthPx = with(compose.density) { geo.columnWidthDp.dp.toPx() }
        val topLayout = textLayout("answer_text")
        for (i in 0 until topLayout.lineCount) {
            assertTrue(
                "Line $i overflows column width (${topLayout.getLineRight(i)} > $colWidthPx)",
                topLayout.getLineRight(i) <= colWidthPx + 1.5f,
            )
        }
        val initialX = compose.onNodeWithTag("answer_text").fetchSemanticsNode().positionInRoot.x
        // Horizontal gestures do not scroll vertically or shift content horizontally
        compose.onNodeWithTag("answer_viewport").performTouchInput { swipeLeft(durationMillis = 200) }
        compose.waitForIdle()
        assertEquals(0, reading.scroll.value)
        assertEquals(initialX, compose.onNodeWithTag("answer_text").fetchSemanticsNode().positionInRoot.x, 0.5f)
        compose.onNodeWithTag("answer_viewport").performTouchInput { swipeRight(durationMillis = 200) }
        compose.waitForIdle()
        assertEquals(0, reading.scroll.value)
        assertEquals(initialX, compose.onNodeWithTag("answer_text").fetchSemanticsNode().positionInRoot.x, 0.5f)

        // Thumb at top limit (fraction = 0)
        val topBitmap = saveScreenshot("09_long_url_top_240dp")
        val thumbTopAngle = geo.trackStartDeg + 4f
        val thumbBotAngle = geo.trackStartDeg + geo.trackSweepDeg - 4f
        assertTrue(
            "Expected thumb brighter than track at top limit",
            indicatorSampleLuma(topBitmap, geo, thumbTopAngle) > indicatorSampleLuma(topBitmap, geo, thumbBotAngle) + 40,
        )

        // First line sits inside the clear center (y >= 65 dp)
        val firstLineTopDp = lineScreenY("answer_text", 0) / compose.density.density
        assertTrue("First line should start in clear center (>= 64 dp), got $firstLineTopDp", firstLineTopDp >= 64f)

        // Scroll to bottom limit and verify thumb moves to bottom endpoint + wrapping unchanged
        compose.runOnIdle { reading.scroll.dispatchRawDelta(reading.scroll.maxValue.toFloat()) }
        // The manual clock must advance for the indicator to recompose at the new fraction.
        compose.mainClock.advanceTimeByFrame()
        compose.waitForIdle()
        val bottomBitmap = saveScreenshot("10_long_url_bottom_240dp")
        assertTrue(
            "Expected thumb brighter than track at bottom limit",
            indicatorSampleLuma(bottomBitmap, geo, thumbBotAngle) > indicatorSampleLuma(bottomBitmap, geo, thumbTopAngle) + 40,
        )
        val bottomLayout = textLayout("answer_text")
        assertEquals(topLayout.lineCount, bottomLayout.lineCount)
        val lastLineBottomPx = compose.onNodeWithTag("answer_text").fetchSemanticsNode().positionInRoot.y +
            bottomLayout.getLineBottom(bottomLayout.lineCount - 1)
        val lastLineBottomDp = lastLineBottomPx / compose.density.density
        assertTrue("Last line should end in clear center (<= 171 dp), got $lastLineBottomDp", lastLineBottomDp <= 171f)
    }

    @Test
    fun reopenedHistoryThreadSupportsFullScreenReadingWithoutAnchorDrift() {
        compose.mainClock.autoAdvance = false
        val turns = listOf(
            ConversationTurn(
                clientCaptureId = "h2",
                question = "Follow up on coffee and links",
                answer = coffeeAnswer.repeat(2),
                createdAt = "2026-12-26T00:00:00Z",
                actions = listOf(
                    CaptureActionDto(
                        domain = "tasks",
                        op = "create",
                        title = "Stop by Blue Bottle",
                        externalId = "task-2",
                        backend = "google_tasks",
                        detail = "Added",
                    ),
                ),
                captureId = "t2",
                outcome = "answered",
                memoryRecallCount = 1,
            ),
            ConversationTurn(
                clientCaptureId = "h1",
                question = "Earlier question",
                answer = "Earlier reply text.",
                createdAt = "2026-12-25T23:55:00Z",
                actions = emptyList(),
                captureId = "t1",
                outcome = "answered",
            ),
        )
        lateinit var reading: AnswerReadingState
        compose.setContent {
            WearHarnessTheme {
                reading = rememberAnswerReadingState("hist-full", finished = true)
                Box(Modifier.size(240.dp)) {
                    AnswerReadingScreen(
                        streaming = null,
                        answer = answer(
                            text = turns.first().answer.orEmpty(),
                            transcript = turns.first().question,
                            clientCaptureId = "hist-full",
                            memoryRecallCount = 1,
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
        compose.mainClock.advanceTimeBy(100)
        compose.waitForIdle()
        val beforeLines = textLayout("answer_text").lineCount
        compose.onNodeWithTag("answer_viewport").performTouchInput {
            down(center)
            moveBy(Offset(0f, -80f))
            advanceEventTime(200)
        }
        compose.waitForIdle()
        assertFalse(reading.controlsVisible)
        repeat(12) { compose.mainClock.advanceTimeByFrame() }
        compose.waitForIdle()
        val geo = CircularViewportGeometry.forDisplay(240f, CircularViewportGeometry.REF_HISTORY_COLUMN_WIDTH_DP)
        val hiddenBitmap = saveScreenshot("11_history_fullscreen_240dp")
        assertTrue(indicatorSampleLuma(hiddenBitmap, geo, 0f) >= 30)
        assertEquals(beforeLines, textLayout("answer_text").lineCount)
        val (anchorOffset, beforeY) = centerLineScreenY("answer_text", 120f * compose.density.density)
        compose.onNodeWithTag("answer_viewport").performTouchInput { up() }
        compose.mainClock.advanceTimeBy(700)
        compose.waitForIdle()
        repeat(10) { compose.mainClock.advanceTimeByFrame() }
        compose.waitForIdle()
        assertTrue(reading.controlsVisible)
        assertEquals("History restore drift", beforeY, lineScreenY("answer_text", anchorOffset), 1f)
        assertEquals(beforeLines, textLayout("answer_text").lineCount)
    }

    @Test
    fun latestAnswerSourceCountHeaderShowsOneFiveNullAndPreservesStreamingDot() {
        var streaming by mutableStateOf<CaptureState.StreamingAnswer?>(
            CaptureState.StreamingAnswer("stream-src", "Checking...", "Weather?"),
        )
        var current by mutableStateOf<CaptureState.Answer?>(null)
        compose.setContent {
            WearHarnessTheme {
                val reading = rememberAnswerReadingState("stream-src", finished = current != null)
                Box(Modifier.size(240.dp)) {
                    AnswerReadingScreen(
                        streaming = streaming,
                        answer = current,
                        reading = reading,
                        onBack = {},
                        onAction = {},
                    )
                }
            }
        }

        // Streaming state keeps live dot and shows no source badge
        compose.onNodeWithContentDescription("Streaming answer").assertIsDisplayed()
        assertEquals(0, compose.onAllNodesWithContentDescription("1 source").fetchSemanticsNodes().size)
        assertEquals(0, compose.onAllNodesWithContentDescription("5 sources").fetchSemanticsNodes().size)

        // Finished with sourceCount = 1
        compose.runOnIdle {
            streaming = null
            current = answer("Sunny today.", "Weather?", clientCaptureId = "stream-src", sourceCount = 1)
        }
        compose.waitForIdle()
        assertEquals(0, compose.onAllNodesWithContentDescription("Streaming answer").fetchSemanticsNodes().size)
        compose.onNodeWithContentDescription("1 source").assertIsDisplayed()
        compose.onNodeWithText("1").assertIsDisplayed()

        // Finished with sourceCount = 5
        compose.runOnIdle {
            current = answer("Rain later.", "Weather?", clientCaptureId = "stream-src", sourceCount = 5)
        }
        compose.waitForIdle()
        compose.onNodeWithContentDescription("5 sources").assertIsDisplayed()
        compose.onNodeWithText("5").assertIsDisplayed()

        // Finished with null (older Worker)
        compose.runOnIdle {
            current = answer("No web results.", "Note?", clientCaptureId = "stream-src", sourceCount = null)
        }
        compose.waitForIdle()
        assertEquals(0, compose.onAllNodesWithContentDescription("5 sources").fetchSemanticsNodes().size)
        assertEquals(0, compose.onAllNodesWithContentDescription("1 source").fetchSemanticsNodes().size)

        // Omitted for stopped, blank, and out-of-bounds counts
        for (omitted in listOf(
            answer("Partial text", "Q", clientCaptureId = "stream-src", outcome = "stopped", sourceCount = 5),
            answer("   ", "Q", clientCaptureId = "stream-src", sourceCount = 5),
            answer("Valid text", "Q", clientCaptureId = "stream-src", sourceCount = 0),
            answer("Valid text", "Q", clientCaptureId = "stream-src", sourceCount = 51),
        )) {
            compose.runOnIdle { current = omitted }
            compose.waitForIdle()
            assertEquals(0, compose.onAllNodesWithContentDescription("5 sources").fetchSemanticsNodes().size)
            assertEquals(0, compose.onAllNodesWithContentDescription("0 sources").fetchSemanticsNodes().size)
            assertEquals(0, compose.onAllNodesWithContentDescription("51 sources").fetchSemanticsNodes().size)
        }
    }

    @Test
    fun historyShowsSourceOnlyAndCombinedOlderTurnsAndOmitsStoppedLatestAndOlder() {
        val turns = listOf(
            ConversationTurn(
                clientCaptureId = "t-latest-stop",
                question = "Latest stopped?",
                answer = null,
                createdAt = "2026-12-28T00:05:00Z",
                actions = emptyList(),
                captureId = "cap-5",
                outcome = "stopped",
                memoryRecallCount = 2,
                sourceCount = 3,
            ),
            ConversationTurn(
                clientCaptureId = "t-old-source-only",
                question = "Single source?",
                answer = "Found one article.",
                createdAt = "2026-12-28T00:04:00Z",
                actions = emptyList(),
                captureId = "cap-4",
                outcome = "answered",
                memoryRecallCount = null,
                sourceCount = 1,
            ),
            ConversationTurn(
                clientCaptureId = "t-old-both",
                question = "Both badges?",
                answer = "Used memory and five web sources.",
                createdAt = "2026-12-28T00:03:00Z",
                actions = emptyList(),
                captureId = "cap-3",
                outcome = "answered",
                memoryRecallCount = 2,
                sourceCount = 5,
            ),
            ConversationTurn(
                clientCaptureId = "t-old-stopped",
                question = "Older stopped?",
                answer = "Stopped earlier.",
                createdAt = "2026-12-28T00:02:00Z",
                actions = emptyList(),
                captureId = "cap-2",
                outcome = "stopped",
                sourceCount = 4,
            ),
            ConversationTurn(
                clientCaptureId = "t-old-blank",
                question = "Older blank?",
                answer = "  ",
                createdAt = "2026-12-28T00:01:00Z",
                actions = emptyList(),
                captureId = "cap-1",
                outcome = "answered",
                sourceCount = 2,
            ),
        )
        compose.setContent {
            WearHarnessTheme {
                val reading = rememberAnswerReadingState("hist-src", finished = true)
                Box(Modifier.size(240.dp)) {
                    AnswerReadingScreen(
                        streaming = null,
                        answer = answer(
                            text = STOPPED_DISPLAY_SUMMARY,
                            transcript = turns.first().question,
                            clientCaptureId = "hist-src",
                            memoryRecallCount = 2,
                            sourceCount = 3,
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
        assertEquals(1, compose.onAllNodesWithContentDescription("1 source").fetchSemanticsNodes().size)
        assertEquals(1, compose.onAllNodesWithContentDescription("5 sources").fetchSemanticsNodes().size)
        assertEquals(0, compose.onAllNodesWithContentDescription("3 sources").fetchSemanticsNodes().size)
        assertEquals(0, compose.onAllNodesWithContentDescription("4 sources").fetchSemanticsNodes().size)
        assertEquals(0, compose.onAllNodesWithContentDescription("2 sources").fetchSemanticsNodes().size)
    }

    @Test
    // The 480px fixtures require an emulator viewport of at least 480x480 pixels.
    fun combinedBadgesAndLongAnswerFit480x480RoundScreenWithLargeFont() {
        lateinit var reading: AnswerReadingState
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(density = 2f, fontScale = 1.4f)) {
                WearHarnessTheme {
                    reading = rememberAnswerReadingState("src-480-large", finished = true)
                    Box(Modifier.size(240.dp).testTag("badge_fixture")) {
                        AnswerReadingScreen(
                            streaming = null,
                            answer = answer(
                                text = coffeeAnswer.repeat(3),
                                transcript = coffeeQuestion,
                                clientCaptureId = "src-480-large",
                                memoryRecallCount = 2,
                                sourceCount = 5,
                            ),
                            reading = reading,
                            onBack = {},
                            onAction = {},
                        )
                    }
                }
            }
        }

        val fixtureBounds = compose.onNodeWithTag("badge_fixture").fetchSemanticsNode().boundsInRoot
        assertEquals("Fixture width", 480f, fixtureBounds.width, 1f)
        assertEquals("Fixture height", 480f, fixtureBounds.height, 1f)
        val backBounds = compose.onNodeWithContentDescription("Back").fetchSemanticsNode().boundsInRoot
        val memoryBounds = compose.onNodeWithContentDescription("Memories used").fetchSemanticsNode().boundsInRoot
        val sourceBounds = compose.onNodeWithContentDescription("5 sources").fetchSemanticsNode().boundsInRoot
        val countBounds = compose.onNodeWithText("5").fetchSemanticsNode().boundsInRoot
        compose.onNodeWithContentDescription("Memories used").assertIsDisplayed()
        compose.onNodeWithContentDescription("5 sources").assertIsDisplayed()
        compose.onNodeWithText("5").assertIsDisplayed()
        compose.onNodeWithContentDescription("Reply").assertIsDisplayed()

        assertTrue("Left badge must not overlap Back button", memoryBounds.right <= backBounds.left + 1f)
        assertTrue("Right badge must not overlap Back button", sourceBounds.left >= backBounds.right - 1f)
        assertTrue("Source count must sit right of globe icon", countBounds.left >= sourceBounds.right - 1f)
        assertInsideRoundFixture("Memory icon", memoryBounds, fixtureBounds)
        assertInsideRoundFixture("Source icon", sourceBounds, fixtureBounds)
        assertInsideRoundFixture("Source count", countBounds, fixtureBounds)
        assertBadgeTextFits("5")

        saveScreenshot("12_source_badges_480_large_font")

        compose.runOnIdle { reading.scroll.dispatchRawDelta(reading.scroll.maxValue.toFloat()) }
        compose.waitForIdle()
        assertTrue(
            "Expected bottom reachable (val=${reading.scroll.value}, max=${reading.scroll.maxValue})",
            reading.scroll.value >= reading.scroll.maxValue - 1,
        )
    }

    @Test
    fun maxTwoDigitSourceBadgeFits480x480RoundCircleWithLargeFont() {
        assertTwoDigitBadgesFit(480)
    }

    @Test
    fun combinedTwoDigitBadgesFit384x384RoundScreenWithLargeFont() {
        assertTwoDigitBadgesFit(384)
    }

    private fun assertTwoDigitBadgesFit(sizePx: Int) {
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(density = 2f, fontScale = 1.4f)) {
                WearHarnessTheme {
                    val reading = rememberAnswerReadingState("badges-$sizePx", finished = true)
                    Box(Modifier.size((sizePx / 2).dp).testTag("badge_fixture")) {
                        AnswerReadingScreen(
                            streaming = null,
                            answer = answer(
                                text = coffeeAnswer,
                                transcript = coffeeQuestion,
                                clientCaptureId = "badges-$sizePx",
                                memoryRecallCount = 42,
                                sourceCount = 50,
                            ),
                            reading = reading,
                            onBack = {},
                            onAction = {},
                        )
                    }
                }
            }
        }

        val fixtureBounds = compose.onNodeWithTag("badge_fixture").fetchSemanticsNode().boundsInRoot
        assertEquals("Fixture width", sizePx.toFloat(), fixtureBounds.width, 1f)
        assertEquals("Fixture height", sizePx.toFloat(), fixtureBounds.height, 1f)
        val memoryIcon = compose.onNodeWithContentDescription("Memories used").fetchSemanticsNode().boundsInRoot
        val sourceIcon = compose.onNodeWithContentDescription("50 sources").fetchSemanticsNode().boundsInRoot
        val memoryCount = compose.onNodeWithText("42").fetchSemanticsNode().boundsInRoot
        val sourceCount = compose.onNodeWithText("50").fetchSemanticsNode().boundsInRoot
        val back = compose.onNodeWithContentDescription("Back").fetchSemanticsNode().boundsInRoot
        assertTrue("Memory badge must not overlap Back", memoryIcon.right <= back.left + 1f && memoryCount.right <= back.left + 1f)
        assertTrue("Source badge must not overlap Back", sourceIcon.left >= back.right - 1f && sourceCount.left >= back.right - 1f)
        assertInsideRoundFixture("Memory icon", memoryIcon, fixtureBounds)
        assertInsideRoundFixture("Memory count", memoryCount, fixtureBounds)
        assertInsideRoundFixture("Source icon", sourceIcon, fixtureBounds)
        assertInsideRoundFixture("Source count", sourceCount, fixtureBounds)
        assertBadgeTextFits("42")
        assertBadgeTextFits("50")
        saveScreenshot("two_digit_badges_${sizePx}_large_font")
    }
}
