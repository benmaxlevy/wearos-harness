package com.wearosharness.ui

import kotlinx.coroutines.flow.Flow

/** Re-checks authorization on every signal, and refreshes only when access returns. */
internal suspend fun observeReviewAuthorization(
    changes: Flow<Unit>,
    authorized: () -> Boolean,
    onInvalidated: () -> Unit,
    onRestored: () -> Unit,
    onChange: () -> Unit,
) {
    var wasAuthorized: Boolean? = null
    changes.collect {
        val isAuthorized = authorized()
        if (!isAuthorized) onInvalidated()
        else if (wasAuthorized == false) onRestored()
        wasAuthorized = isAuthorized
        onChange()
    }
}
