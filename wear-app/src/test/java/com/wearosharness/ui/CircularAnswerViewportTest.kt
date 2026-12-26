package com.wearosharness.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.hypot

class CircularAnswerViewportTest {
    @Test
    fun reference240GeometryMatchesSpec() {
        val geo = CircularViewportGeometry.forDisplay(240f)
        assertEquals(1f, geo.geoScale, 0.0001f)
        assertEquals(120f, geo.centerDp, 0.0001f)
        assertEquals(120f, geo.outerRadiusDp, 0.0001f)
        assertEquals(168f, geo.columnWidthDp, 0.0001f)
        assertEquals(36f, geo.centerDp - geo.columnWidthDp / 2f, 0.0001f)
        assertEquals(65f, geo.compactTopDp, 0.0001f)
        assertEquals(170f, geo.compactBottomDp, 0.0001f)
        assertEquals(105f, geo.compactHeightDp, 0.0001f)
        assertEquals(-2.5f, geo.compactCenterOffsetYDp, 0.0001f)
        assertEquals(112f, geo.indicatorRadiusDp, 0.0001f)
        assertEquals(3f, geo.indicatorStrokeDp, 0.0001f)
        assertEquals(81f, geo.trackArcLengthDp, 0.0001f)
        assertEquals(39f, geo.thumbArcLengthDp, 0.0001f)
        assertEquals((81.0 / 112.0) * (180.0 / PI), geo.trackSweepDeg.toDouble(), 0.001)
        assertEquals((39.0 / 112.0) * (180.0 / PI), geo.thumbSweepDeg.toDouble(), 0.001)
        // Centered at 3 o'clock (0 degrees)
        assertEquals(0f, geo.trackStartDeg + geo.trackSweepDeg / 2f, 0.0001f)
    }

    @Test
    fun compactViewportFitsInsideCircleAndClearsCurvedIndicator() {
        for (size in listOf(180f, 192f, 226f, 240f, 300f)) {
            for (colRef in listOf(
                CircularViewportGeometry.REF_COLUMN_WIDTH_DP,
                CircularViewportGeometry.REF_HISTORY_COLUMN_WIDTH_DP,
            )) {
                val geo = CircularViewportGeometry.forDisplay(size, colRef)
                val halfCol = geo.columnWidthDp / 2f
                val topDy = geo.compactTopDp - geo.centerDp
                val bottomDy = geo.compactBottomDp - geo.centerDp
                assertTrue(
                    "Top corner must stay within display circle at $size dp (col=$colRef)",
                    hypot(halfCol, topDy) <= geo.outerRadiusDp,
                )
                assertTrue(
                    "Bottom corner must stay within display circle at $size dp (col=$colRef)",
                    hypot(halfCol, bottomDy) <= geo.outerRadiusDp,
                )
                val endRad = (geo.trackSweepDeg / 2f) * (PI / 180.0)
                val indicatorMinX = geo.centerDp + geo.indicatorRadiusDp * cos(endRad).toFloat() - geo.indicatorStrokeDp / 2f
                val textMaxX = geo.centerDp + halfCol
                assertTrue(
                    "Indicator must clear text column at $size dp (textMaxX=$textMaxX, indMinX=$indicatorMinX)",
                    indicatorMinX > textMaxX + 10f * geo.geoScale,
                )
            }
        }
    }

    @Test
    fun thumbReachesBothEndpointsAndIsProportional() {
        val geo = CircularViewportGeometry.forDisplay(240f)
        val start = geo.thumbStartDeg(0f)
        val mid = geo.thumbStartDeg(0.5f)
        val end = geo.thumbStartDeg(1f)
        assertEquals(geo.trackStartDeg, start, 0.0001f)
        assertEquals(geo.trackStartDeg + geo.trackSweepDeg, end + geo.thumbSweepDeg, 0.0001f)
        assertEquals(0f, mid + geo.thumbSweepDeg / 2f, 0.0001f)
        assertEquals(start, geo.thumbStartDeg(-0.25f), 0.0001f)
        assertEquals(end, geo.thumbStartDeg(1.5f), 0.0001f)
    }

    @Test
    fun display192ScalesProportionallyWithInvariantAngles() {
        val ref = CircularViewportGeometry.forDisplay(240f)
        val small = CircularViewportGeometry.forDisplay(192f)
        assertEquals(0.8f, small.geoScale, 0.0001f)
        assertEquals(96f, small.centerDp, 0.0001f)
        assertEquals(134.4f, small.columnWidthDp, 0.0001f)
        assertEquals(52f, small.compactTopDp, 0.0001f)
        assertEquals(136f, small.compactBottomDp, 0.0001f)
        assertEquals(89.6f, small.indicatorRadiusDp, 0.0001f)
        assertEquals(2.4f, small.indicatorStrokeDp, 0.0001f)
        assertEquals(ref.trackSweepDeg, small.trackSweepDeg, 0.0001f)
        assertEquals(ref.thumbSweepDeg, small.thumbSweepDeg, 0.0001f)
    }
}
