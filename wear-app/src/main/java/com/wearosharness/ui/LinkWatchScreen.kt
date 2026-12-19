package com.wearosharness.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.focusable
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.input.rotary.onRotaryScrollEvent
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.wear.compose.foundation.lazy.ScalingLazyColumn
import androidx.wear.compose.foundation.lazy.rememberScalingLazyListState
import androidx.wear.compose.material.CircularProgressIndicator
import androidx.wear.compose.material.MaterialTheme
import androidx.wear.compose.material.PositionIndicator
import androidx.wear.compose.material.Scaffold
import androidx.wear.compose.material.Text
import kotlinx.coroutines.launch

/**
 * First-run and relinking screen displaying the setup page address,
 * short-lived pairing code, approval status, and a button to request a new code.
 */
@Composable
fun LinkWatchScreen(
    state: CaptureState.LinkRequired,
    onRequestNewCode: () -> Unit,
    onSettings: () -> Unit,
) {
    val listState = rememberScalingLazyListState()
    val scale = rememberWatchScale()
    val scope = rememberCoroutineScope()
    val focusRequester = remember { FocusRequester() }
    LaunchedEffect(Unit) { focusRequester.requestFocus() }

    Scaffold(
        positionIndicator = { PositionIndicator(scalingLazyListState = listState) },
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(WearPalette.Background),
        ) {
            ScalingLazyColumn(
                state = listState,
                modifier = Modifier
                    .fillMaxSize()
                    .focusRequester(focusRequester)
                    .onRotaryScrollEvent { event ->
                        scope.launch { listState.scrollBy(event.verticalScrollPixels) }
                        true
                    }
                    .focusable()
                    .padding(horizontal = (18 * scale).dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy((6 * scale).dp),
            ) {
                item { WearCircleButton(icon = WearIcons.Settings, contentDescription = "Settings", onClick = onSettings) }
                item {
                    Text(
                        text = "Link watch",
                        fontSize = (19 * scale).sp,
                        fontWeight = FontWeight.Medium,
                        color = WearPalette.TextPrimary,
                        textAlign = TextAlign.Center,
                    )
                }

                item {
                    Text(
                        text = state.setupUrl,
                        style = MaterialTheme.typography.caption2,
                        color = WearPalette.TextSecondary,
                        textAlign = TextAlign.Center,
                    )
                }

                item {
                    if (state.isLoading) {
                        CircularProgressIndicator(
                            modifier = Modifier
                                .padding(vertical = 8.dp)
                                .size((30 * scale).dp),
                            indicatorColor = WearPalette.Primary,
                            trackColor = WearPalette.Surface,
                            strokeWidth = 3.dp,
                        )
                    } else if (!state.pairingCode.isNullOrBlank()) {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = (6 * scale).dp, vertical = 2.dp)
                                .clip(RoundedCornerShape((15 * scale).dp))
                                .background(WearPalette.Surface)
                                .padding(horizontal = (10 * scale).dp, vertical = (9 * scale).dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = state.pairingCode,
                                fontFamily = FontFamily.Monospace,
                                fontWeight = FontWeight.Bold,
                                fontSize = (19 * scale).sp,
                                letterSpacing = 1.sp,
                                color = if (state.isExpired) WearPalette.TextSecondary else WearPalette.Primary,
                                textAlign = TextAlign.Center,
                            )
                        }
                    }
                }

                item {
                    val statusColor = when {
                        state.isExpired -> WearPalette.Warning
                        state.errorMessage != null -> WearPalette.ErrorText
                        else -> WearPalette.TextSecondary
                    }
                    Text(
                        text = state.errorMessage ?: state.statusMessage,
                        fontSize = if (state.isExpired) (16 * scale).sp else (13 * scale).sp,
                        fontWeight = if (state.isExpired) FontWeight.Medium else FontWeight.Normal,
                        color = statusColor,
                        textAlign = TextAlign.Center,
                    )
                }

                if (state.isExpired) {
                    item {
                        Text(
                            text = "Request a new code",
                            fontSize = (13 * scale).sp,
                            color = WearPalette.TextSecondary,
                            textAlign = TextAlign.Center,
                        )
                    }
                }

                item {
                    Spacer(modifier = Modifier.height(2.dp))
                    WearPillButton(
                        text = "New code",
                        onClick = onRequestNewCode,
                        isPrimary = state.isExpired || state.pairingCode == null,
                    )
                }
            }
        }
    }
}
