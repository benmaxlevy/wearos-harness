package com.wearosharness.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.focusable
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.rotary.onRotaryScrollEvent
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.material.Colors
import androidx.wear.compose.material.Icon
import androidx.wear.compose.material.MaterialTheme
import androidx.wear.compose.material.Text
import kotlinx.coroutines.launch

/** Figma dark palette tokens aligned to the 240x240 logical watch reference. */
object WearPalette {
    val Background = Color.Black
    val Outline = Color(0xFF303846)
    val Surface = Color(0xFF1B2029)
    val SurfaceAlt = Color(0xFF232B36)
    val SurfaceTrack = Color(0xFF232B36)
    val Primary = Color(0xFFA8C7FA)
    val OnPrimary = Color(0xFF102641)
    val UnreadDot = Color(0xFF8AB4F8)
    val Success = Color(0xFF82DAA3)
    val SuccessSurface = Color(0xFF1B2029)
    val Recording = Color(0xFFEF5350)
    val Error = Color(0xFFEF5350)
    val ErrorText = Color(0xFFFCA5A5)
    val Warning = Color(0xFFF3C577)
    val TextPrimary = Color(0xFFF3F5F8)
    val TextSecondary = Color(0xFFA7B0C0)
    val TextMuted = Color(0xFFA7B0C0)
}

private val WearMaterialColors = Colors(
    primary = WearPalette.Primary,
    primaryVariant = WearPalette.Primary,
    secondary = WearPalette.Surface,
    secondaryVariant = WearPalette.SurfaceAlt,
    background = WearPalette.Background,
    surface = WearPalette.Surface,
    error = WearPalette.Error,
    onPrimary = WearPalette.OnPrimary,
    onSecondary = WearPalette.TextPrimary,
    onBackground = WearPalette.TextPrimary,
    onSurface = WearPalette.TextPrimary,
    onError = WearPalette.Background,
)

@Composable
fun WearHarnessTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colors = WearMaterialColors,
        content = content,
    )
}

@Composable
fun rememberWatchScale(): Float {
    val config = LocalConfiguration.current
    val minDp = minOf(config.screenWidthDp, config.screenHeightDp).coerceAtLeast(180)
    return (minDp / 240f).coerceIn(0.85f, 1.35f)
}

/**
 * Round-display centered scrollable container with rotary support so larger accessibility
 * text sizes and tall system screens remain legible and reachable without clipping.
 */
@Composable
fun WearScrollableColumn(
    modifier: Modifier = Modifier,
    horizontalPadding: Dp = 24.dp,
    verticalPadding: Dp = 22.dp,
    spacing: Dp = 8.dp,
    requestRotaryFocus: Boolean = true,
    content: @Composable ColumnScope.() -> Unit,
) {
    val scroll = rememberScrollState()
    val scope = rememberCoroutineScope()
    val focus = remember { FocusRequester() }
    if (requestRotaryFocus) {
        LaunchedEffect(Unit) { focus.requestFocus() }
    }
    Box(
        modifier = modifier
            .fillMaxSize()
            .background(WearPalette.Background),
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .then(if (requestRotaryFocus) Modifier.focusRequester(focus) else Modifier)
                .onRotaryScrollEvent { event ->
                    scope.launch { scroll.scrollBy(event.verticalScrollPixels) }
                    true
                }
                .focusable()
                .verticalScroll(scroll)
                .padding(PaddingValues(horizontal = horizontalPadding, vertical = verticalPadding)),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(spacing, Alignment.CenterVertically),
            content = content,
        )
    }
}

@Composable
fun WearPillButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    isPrimary: Boolean = false,
    enabled: Boolean = true,
    icon: ImageVector? = null,
    showUnreadDot: Boolean = false,
    contentDescriptionOverride: String? = null,
    minHeight: Dp = 40.dp,
    fontSize: androidx.compose.ui.unit.TextUnit = 13.sp,
    contentColor: Color? = null,
    borderColor: Color? = null,
    leadingContent: (@Composable () -> Unit)? = null,
) {
    val bg = if (isPrimary) WearPalette.Primary else WearPalette.Surface
    val fg = contentColor ?: if (isPrimary) WearPalette.OnPrimary else WearPalette.TextPrimary
    Box(contentAlignment = Alignment.Center) {
        Box(
            modifier = modifier
                .heightIn(min = minHeight)
                .then(
                    if (contentDescriptionOverride != null) {
                        Modifier.clearAndSetSemantics {
                            role = Role.Button
                            contentDescription = contentDescriptionOverride
                            if (enabled) {
                                onClick {
                                    onClick()
                                    true
                                }
                            } else {
                                disabled()
                            }
                        }
                    } else {
                        Modifier
                    },
                )
                .clip(RoundedCornerShape(999.dp))
                .background(if (enabled) bg else WearPalette.SurfaceAlt)
                .then(
                    if (borderColor != null && enabled) {
                        Modifier.border(1.dp, borderColor, RoundedCornerShape(999.dp))
                    } else {
                        Modifier
                    },
                )
                .clickable(enabled = enabled, onClick = onClick),
            contentAlignment = Alignment.Center,
        ) {
            androidx.compose.foundation.layout.Row(
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (leadingContent != null) {
                    leadingContent()
                } else if (icon != null) {
                    Icon(
                        imageVector = icon,
                        contentDescription = null,
                        tint = if (enabled) fg else WearPalette.TextSecondary,
                        modifier = Modifier.size(18.dp),
                    )
                }
                Text(
                    text = text,
                    color = if (enabled) fg else WearPalette.TextSecondary,
                    fontSize = fontSize,
                    fontWeight = FontWeight.Medium,
                    textAlign = TextAlign.Center,
                )
            }
        }
        if (showUnreadDot) {
            Box(
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .padding(top = 2.dp, end = 6.dp)
                    .size(8.dp)
                    .background(WearPalette.UnreadDot, CircleShape)
                    .then(
                        if (contentDescriptionOverride == null) {
                            Modifier.semantics { contentDescription = "Unread answer" }
                        } else {
                            Modifier
                        },
                    ),
            )
        }
    }
}

@Composable
fun WearTextButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Box(
        modifier = modifier
            .heightIn(min = 40.dp)
            .clip(RoundedCornerShape(999.dp))
            .clickable(onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 8.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = text,
            color = WearPalette.TextSecondary,
            fontSize = 13.sp,
            fontWeight = FontWeight.Medium,
            textAlign = TextAlign.Center,
        )
    }
}

@Composable
fun WearCircleButton(
    icon: ImageVector,
    contentDescription: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    size: Dp = 44.dp,
    touchTargetSize: Dp = size,
    iconSize: Dp = 22.dp,
    backgroundColor: Color = WearPalette.SurfaceAlt,
    tint: Color = WearPalette.TextPrimary,
    showUnreadDot: Boolean = false,
    overlay: (@Composable BoxScope.() -> Unit)? = null,
    enabled: Boolean = true,
) {
    Box(
        modifier = modifier
            .size(maxOf(size, touchTargetSize))
            .clip(CircleShape)
            .clickable(enabled = enabled, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .size(size)
                .clip(CircleShape)
                .background(backgroundColor),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = icon,
                contentDescription = contentDescription,
                tint = tint,
                modifier = Modifier.size(iconSize),
            )
            if (showUnreadDot) {
                Box(
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .padding(5.dp)
                        .size(8.dp)
                        .background(WearPalette.UnreadDot, CircleShape)
                        .semantics { this.contentDescription = "Unread answer" },
                )
            }
            overlay?.invoke(this)
        }
    }
}
