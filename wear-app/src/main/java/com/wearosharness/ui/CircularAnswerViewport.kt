package com.wearosharness.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import kotlin.math.PI

/**
 * Display-proportional geometry for the round answer viewport and curved scroll indicator.
 * All reference constants come from the 240×240 dp Wear OS design spec (WEAR-028).
 */
internal data class CircularViewportGeometry(
    val displaySizeDp: Float,
    val geoScale: Float,
    val centerDp: Float,
    val outerRadiusDp: Float,
    val columnWidthDp: Float,
    val compactTopDp: Float,
    val compactBottomDp: Float,
    val compactHeightDp: Float,
    val compactCenterOffsetYDp: Float,
    val indicatorRadiusDp: Float,
    val indicatorStrokeDp: Float,
    val trackArcLengthDp: Float,
    val thumbArcLengthDp: Float,
    val trackSweepDeg: Float,
    val thumbSweepDeg: Float,
    val trackStartDeg: Float,
) {
    /** Returns the start angle in degrees for the curved scroll thumb at [fraction] in `[0, 1]`. */
    fun thumbStartDeg(fraction: Float): Float {
        val clamped = fraction.coerceIn(0f, 1f)
        return trackStartDeg + (trackSweepDeg - thumbSweepDeg) * clamped
    }

    companion object {
        const val REF_DISPLAY_DP = 240f
        const val REF_COLUMN_WIDTH_DP = 168f
        const val REF_HISTORY_COLUMN_WIDTH_DP = 170f
        const val REF_COMPACT_TOP_DP = 65f
        const val REF_COMPACT_BOTTOM_DP = 170f
        const val REF_OUTER_RADIUS_DP = 120f
        const val REF_INDICATOR_RADIUS_DP = 112f
        const val REF_INDICATOR_STROKE_DP = 3f
        const val REF_TRACK_ARC_LENGTH_DP = 81f
        const val REF_THUMB_ARC_LENGTH_DP = 39f

        fun forDisplay(
            minScreenDp: Float,
            columnWidthRefDp: Float = REF_COLUMN_WIDTH_DP,
        ): CircularViewportGeometry {
            val safeSize = minScreenDp.coerceAtLeast(1f)
            val s = safeSize / REF_DISPLAY_DP
            val center = safeSize / 2f
            val outerRadius = REF_OUTER_RADIUS_DP * s
            val compactTop = REF_COMPACT_TOP_DP * s
            val compactBottom = REF_COMPACT_BOTTOM_DP * s
            val compactHeight = compactBottom - compactTop
            val compactCenterOffsetY = (compactTop + compactBottom) / 2f - center
            val indicatorRadius = REF_INDICATOR_RADIUS_DP * s
            val trackArcLength = REF_TRACK_ARC_LENGTH_DP * s
            val thumbArcLength = REF_THUMB_ARC_LENGTH_DP * s
            val trackSweepDeg = ((trackArcLength / indicatorRadius) * (180.0 / PI)).toFloat()
            val thumbSweepDeg = ((thumbArcLength / indicatorRadius) * (180.0 / PI)).toFloat()
            return CircularViewportGeometry(
                displaySizeDp = safeSize,
                geoScale = s,
                centerDp = center,
                outerRadiusDp = outerRadius,
                columnWidthDp = columnWidthRefDp * s,
                compactTopDp = compactTop,
                compactBottomDp = compactBottom,
                compactHeightDp = compactHeight,
                compactCenterOffsetYDp = compactCenterOffsetY,
                indicatorRadiusDp = indicatorRadius,
                indicatorStrokeDp = REF_INDICATOR_STROKE_DP * s,
                trackArcLengthDp = trackArcLength,
                thumbArcLengthDp = thumbArcLength,
                trackSweepDeg = trackSweepDeg,
                thumbSweepDeg = thumbSweepDeg,
                trackStartDeg = -trackSweepDeg / 2f,
            )
        }
    }
}

/**
 * Clips the reading layer to the full display circle and cross-fades the area outside
 * `[compactTopPx, compactBottomPx]` in sync with [controlsAlpha].
 *
 * When [controlsAlpha] is `1f`, the area outside the compact viewport is cleared completely.
 * When [controlsAlpha] is `0f`, the full display circle is shown with full opacity.
 */
internal fun Modifier.circularViewportMask(
    geometry: CircularViewportGeometry,
    controlsAlpha: Float,
): Modifier = this
    .graphicsLayer {
        compositingStrategy = if (controlsAlpha > 0f) {
            CompositingStrategy.Offscreen
        } else {
            CompositingStrategy.Auto
        }
    }
    .drawWithContent {
        val center = Offset(size.width / 2f, size.height / 2f)
        val outerRadiusPx = minOf(size.width, size.height) / 2f
        if (outerRadiusPx <= 0f) return@drawWithContent
        val circlePath = Path().apply {
            addOval(
                Rect(
                    left = center.x - outerRadiusPx,
                    top = center.y - outerRadiusPx,
                    right = center.x + outerRadiusPx,
                    bottom = center.y + outerRadiusPx,
                ),
            )
        }
        clipPath(circlePath) {
            this@drawWithContent.drawContent()

            val clampedControls = controlsAlpha.coerceIn(0f, 1f)
            if (clampedControls > 0f) {
                val compactCenterY = size.height / 2f + geometry.compactCenterOffsetYDp.dp.toPx()
                val halfCompactHeight = (geometry.compactHeightDp / 2f).dp.toPx()
                val compactTopPx = (compactCenterY - halfCompactHeight).coerceIn(0f, size.height)
                val compactBottomPx = (compactCenterY + halfCompactHeight).coerceIn(0f, size.height)
                val outsideAlpha = 1f - clampedControls
                val blend = if (outsideAlpha <= 0f) BlendMode.Clear else BlendMode.DstIn
                val maskColor = if (outsideAlpha <= 0f) Color.Transparent else Color.Black.copy(alpha = outsideAlpha)

                if (compactTopPx > 0f) {
                    drawRect(
                        color = maskColor,
                        topLeft = Offset.Zero,
                        size = Size(size.width, compactTopPx),
                        blendMode = blend,
                    )
                }
                if (compactBottomPx < size.height) {
                    drawRect(
                        color = maskColor,
                        topLeft = Offset(0f, compactBottomPx),
                        size = Size(size.width, size.height - compactBottomPx),
                        blendMode = blend,
                    )
                }
            }
        }
    }

/**
 * Curved scroll indicator centered at 3 o'clock inside the right bezel.
 * Remains fixed to the screen and stays visible in both compact and full-screen reading modes.
 */
@Composable
internal fun CurvedScrollIndicator(
    geometry: CircularViewportGeometry,
    scrollFraction: Float,
    modifier: Modifier = Modifier,
) {
    val trackColor = WearPalette.SurfaceTrack
    val thumbColor = WearPalette.TextSecondary
    Canvas(
        modifier = modifier
            .fillMaxSize()
            .testTag("answer_indicator"),
    ) {
        val radiusPx = geometry.indicatorRadiusDp.dp.toPx()
        val strokePx = geometry.indicatorStrokeDp.dp.toPx()
        val center = Offset(size.width / 2f, size.height / 2f)
        val topLeft = Offset(center.x - radiusPx, center.y - radiusPx)
        val arcSize = Size(radiusPx * 2f, radiusPx * 2f)
        val stroke = Stroke(width = strokePx, cap = StrokeCap.Round)

        drawArc(
            color = trackColor,
            startAngle = geometry.trackStartDeg,
            sweepAngle = geometry.trackSweepDeg,
            useCenter = false,
            topLeft = topLeft,
            size = arcSize,
            style = stroke,
        )
        drawArc(
            color = thumbColor,
            startAngle = geometry.thumbStartDeg(scrollFraction),
            sweepAngle = geometry.thumbSweepDeg,
            useCenter = false,
            topLeft = topLeft,
            size = arcSize,
            style = stroke,
        )
    }
}
