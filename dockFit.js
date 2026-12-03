// SPDX-License-Identifier: MIT

export function launcherExtraLength(length, width) {
    return Math.round(length * (width - 100) / 100);
}

/**
 * Choose the first permitted layout that fits. Sizes are logical icon sizes
 * (ascending). The caller measures each candidate in allocated stage pixels.
 *
 * @param options
 */
export function planDockFit({
    sizes, available, canHideSecondary, secondaryHidden, restoreMargin = 0, preferredWidth = 100, measure,
}) {
    const preferred = sizes.at(-1);
    const restoreLimit = available - (secondaryHidden && canHideSecondary ? restoreMargin : 0);
    const requestedWidth = 100 + 5 * Math.round((preferredWidth - 100) / 5);
    const fullLayout = width => ({
        size: preferred, appsOnly: false, length: measure(preferred, false, width), width, scroll: false,
    });
    const widestFit = limit => {
        const requested = fullLayout(requestedWidth);
        if (requested.length <= limit)
            return requested;
        if (requestedWidth === 100)
            return null;

        let fitting = fullLayout(100);
        if (fitting.length > limit)
            return null;
        let low = 1;
        let high = (requestedWidth - 100) / 5 - 1;
        while (low <= high) {
            const step = (low + high) >> 1;
            const candidate = fullLayout(100 + 5 * step);
            if (candidate.length <= limit) {
                fitting = candidate;
                low = step + 1;
            } else {
                high = step - 1;
            }
        }
        return fitting;
    };
    const full = widestFit(restoreLimit);
    if (full)
        return full;

    const appsOnly = canHideSecondary;
    for (let i = sizes.length - 1; i >= 0; i--) {
        const size = sizes[i];
        const length = measure(size, appsOnly, 100);
        if (length <= available)
            return {size, appsOnly, length, width: 100, scroll: false};

        if (i === 0) {
            // A deferred restoration must never cause avoidable scrolling.
            return (restoreLimit < available ? widestFit(available) : null) ??
                {size, appsOnly, length, width: 100, scroll: true};
        }
    }

    return full;
}
