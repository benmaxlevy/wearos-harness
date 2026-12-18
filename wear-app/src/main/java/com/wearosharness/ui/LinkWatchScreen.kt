package com.wearosharness.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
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

/**
 * First-run and relinking screen displaying the setup page address,
 * short-lived pairing code, approval status, and a button to request a new code.
 */
@Composable
fun LinkWatchScreen(
    state: CaptureState.LinkRequired,
    onRequestNewCode: () -> Unit,
) {
    val listState = rememberScalingLazyListState()
    val scale = rememberWatchScale()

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
                    .padding(horizontal = (18 * scale).dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy((6 * scale).dp),
            ) {
                item {
                    Text(
                        text = "Link watch",
                        style = MaterialTheme.typography.title3,
                        color = WearPalette.TextPrimary,
                        textAlign = TextAlign.Center,
                    )
                }

                item {
                    Text(
                        text = state.setupUrl,
                        style = MaterialTheme.typography.caption2,
                        color = WearPalette.Primary,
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
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = 4.dp),
                        ) {
                            Text(
                                text = state.pairingCode,
                                fontFamily = FontFamily.Monospace,
                                fontWeight = FontWeight.Bold,
                                fontSize = (20 * scale).sp,
                                letterSpacing = 1.5.sp,
                                color = if (state.isExpired) WearPalette.TextSecondary else WearPalette.Success,
                                textAlign = TextAlign.Center,
                            )
                        }
                    }
                }

                item {
                    val statusColor = when {
                        state.errorMessage != null -> WearPalette.ErrorText
                        state.isExpired -> WearPalette.Warning
                        else -> WearPalette.TextMuted
                    }
                    Text(
                        text = state.errorMessage ?: state.statusMessage,
                        style = MaterialTheme.typography.caption1,
                        color = statusColor,
                        textAlign = TextAlign.Center,
                    )
                }

                item {
                    Spacer(modifier = Modifier.height(2.dp))
                    WearPillButton(
                        text = if (state.isExpired || state.pairingCode == null) "New code" else "Refresh code",
                        onClick = onRequestNewCode,
                        isPrimary = state.isExpired || state.pairingCode == null,
                    )
                }
            }
        }
    }
}
