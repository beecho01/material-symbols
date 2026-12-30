(() => {
    "use strict";

    // Define the base path for the icons
    const iconSet = "material_symbols";

    // Cache for storing icon lists
    const iconListCache = {};

    // Cache for storing individual icons
    const iconCache = {};

    // Icon requests in progress, so cards showing the same icon share one
    const pendingIcons = {};

    // About five minutes of retries once the integration reports ready
    const iconMaxAttempts = 39;

    // Integration ready check
    let integrationReady = false;
    let readyCheckPromise = null;

    // Wait until the integration's icon endpoints respond. HA serves the frontend
    // before every integration is set up, so this keeps retrying (backoff capped at
    // maxDelay) rather than giving up; a page loaded during startup recovers on its
    // own. All callers share one in-flight check.
    async function checkIntegrationReady(delay = 1000, maxDelay = 10000) {
        if (integrationReady) {
            return true;
        }

        if (readyCheckPromise) {
            return readyCheckPromise;
        }

        readyCheckPromise = (async () => {
            for (let attempt = 1; ; attempt++) {
                try {
                    const testUrl = `/${iconSet}/m3o/icons.json`;
                    const response = await fetch(testUrl, {
                        cache: 'no-cache',
                        headers: { 'Cache-Control': 'no-cache' }
                    });
                    if (response.ok) {
                        integrationReady = true;
                        console.debug(`Material Symbols integration ready after ${attempt} attempt(s)`);
                        return true;
                    }
                } catch (error) {
                    console.debug(`Integration ready check attempt ${attempt} failed:`, error.message);
                }

                if (attempt === 5) {
                    console.warn("Material Symbols integration not ready after 5 attempts, still retrying");
                }
                await new Promise(resolve => setTimeout(resolve, Math.min(delay * Math.pow(1.5, attempt - 1), maxDelay)));
            }
        })();

        return readyCheckPromise;
    }

    // Drop an earlier "ready" result and ask the server again. HA may have restarted
    // since. If a check is already running, wait for that one.
    function recheckIntegrationReady() {
        if (integrationReady) {
            integrationReady = false;
            readyCheckPromise = null;
        }
        return checkIntegrationReady();
    }

    // Function to fetch the list of icons for a given set with retry logic
    async function fetchIconList(set) {
        console.debug(`Fetching icon list for set: ${set}`);
        
        // Check cache first
        if (iconListCache[set]) {
            console.debug(`Icon list for set ${set} found in cache`);
            return iconListCache[set];
        }

        // Wait for integration to be ready
        await checkIntegrationReady();

        const url = `/${iconSet}/${set}/icons.json`;
        let lastError = null;

        // Retry logic
        for (let attempt = 1; attempt <= 3; attempt++) {
            try {
                console.debug(`Fetching icon list for ${set}, attempt ${attempt}`);
                const response = await fetch(url, {
                    cache: 'no-cache',
                    headers: { 'Cache-Control': 'no-cache' }
                });
                
                if (!response.ok) {
                    throw new Error(`HTTP ${response.status}: ${response.statusText}`);
                }
                
                const data = await response.json();
                if (!Array.isArray(data)) {
                    throw new Error(`Unexpected data format for ${set}: expected array`);
                }
                
                const iconNames = data.map(icon => icon.name).filter(Boolean);
                if (iconNames.length === 0) {
                    throw new Error(`No valid icons found in ${set}`);
                }
                
                iconListCache[set] = iconNames;
                console.debug(`Fetched and cached icon list for set ${set}: ${iconNames.length} icons`);
                return iconNames;
            } catch (error) {
                lastError = error;
                console.warn(`Error fetching icon list for ${set} (attempt ${attempt}):`, error.message);
                
                if (attempt < 3) {
                    await new Promise(resolve => setTimeout(resolve, 500 * attempt));
                }
            }
        }
        
        console.error(`Failed to fetch icon list for ${set} after 3 attempts:`, lastError);
        return [];
    }

    // Fetch one SVG and return its icon data, or throw
    async function fetchIcon(set, iconName) {
        const response = await fetch(`/${iconSet}/${set}/${iconName}.svg`);
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        const svgText = await response.text();
        if (!svgText || !svgText.trim()) {
            throw new Error(`Empty SVG response for ${iconName} in ${set}`);
        }

        const parser = new DOMParser();
        const svgDoc = parser.parseFromString(svgText, "image/svg+xml");

        // Check for parsing errors
        const parseError = svgDoc.querySelector("parsererror");
        if (parseError) {
            throw new Error(`SVG parsing error for ${iconName} in ${set}`);
        }

        const svgElement = svgDoc.querySelector("svg");
        if (!svgElement) {
            throw new Error(`No SVG element found for ${iconName} in ${set}`);
        }

        const paths = Array.from(svgElement.querySelectorAll("path"))
            .map(path => path.getAttribute("d"))
            .filter(Boolean);

        if (paths.length === 0) {
            throw new Error(`No valid paths found in SVG for ${iconName} in ${set}`);
        }

        return {
            viewBox: svgElement.getAttribute("viewBox") || "0 0 24 24",
            path: paths.join(" ")
        };
    }

    // Load an icon, retrying until it arrives. ha-icon asks once and never again, so
    // returning null leaves the icon blank until its card is re-created. The readiness
    // check alone isn't enough: HA can restart after it has passed, it only covers m3o,
    // and HA's service worker can answer it from cache while the integration is down.
    async function loadIcon(set, iconName) {
        for (let attempt = 1; ; attempt++) {
            try {
                const iconData = await fetchIcon(set, iconName);
                console.debug(`Fetched icon ${iconName} from set ${set} after ${attempt} attempt(s)`);
                return iconData;
            } catch (error) {
                console.debug(`Error fetching icon ${iconName} from ${set} (attempt ${attempt}):`, error.message);

                // Stop early if the icon list shows there is no such icon
                const iconNames = iconListCache[set];
                const unknownIcon = attempt > 1 && iconNames && !iconNames.includes(iconName);
                if (unknownIcon || attempt >= iconMaxAttempts) {
                    console.error(`Failed to fetch icon ${iconName} from ${set}:`, error);
                    return null;
                }
            }

            // Wait out a restart on the shared check, then back off (capped at 10s)
            await recheckIntegrationReady();
            await new Promise(resolve => setTimeout(resolve, Math.min(200 * Math.pow(1.5, attempt - 1), 10000)));
        }
    }

    // List of icon sets to load
    const iconSets = ["m3o", "m3of", "m3s", "m3sf", "m3r", "m3rf"];

    // Initialise the icon system
    (async () => {
        try {
            console.debug("Material Symbols: Starting initialisation");

            // Define the custom icons for each set straight away, before any await.
            // HA's ha-icon only calls getIcon for a prefix that is already registered;
            // an icon rendered before registration stays blank until it is re-created.
            // getIcon retries, and getIconList waits for the integration, by themselves.
            iconSets.forEach(set => {
                window.customIcons = window.customIcons || {};
                window.customIcons[set] = {
                    getIcon: (iconName) => {
                        const key = `${set}:${iconName}`;

                        // Check cache first
                        if (iconCache[key]) {
                            console.debug(`Icon ${iconName} from set ${set} found in cache`);
                            return Promise.resolve(iconCache[key]);
                        }

                        if (!pendingIcons[key]) {
                            pendingIcons[key] = loadIcon(set, iconName).then(iconData => {
                                delete pendingIcons[key];
                                if (iconData) {
                                    iconCache[key] = iconData;
                                }
                                return iconData;
                            });
                        }
                        return pendingIcons[key];
                    },
                    getIconList: async () => {
                        try {
                            const iconNames = await fetchIconList(set);
                            return iconNames.map(name => ({ name }));
                        } catch (error) {
                            console.error(`Error getting icon list for ${set}:`, error);
                            return [];
                        }
                    }
                };
            });
            
            console.debug(`Material Symbols: Custom icons defined for all sets`);

            // Pre-load all icon lists in the background once the integration is ready
            const fetchPromises = iconSets.map(async (set) => {
                try {
                    await fetchIconList(set);
                    return { set, success: true };
                } catch (error) {
                    console.error(`Error fetching icon list for ${set}:`, error);
                    return { set, success: false, error };
                }
            });

            // Promise.all, not allSettled: each fetch above catches its own errors, and
            // allSettled needs Chrome 76. HA supports Chrome 67 and loads this file as-is.
            const results = await Promise.all(fetchPromises);
            const successful = results.filter(result => result.success).length;

            console.debug(`Material Symbols: Fetched ${successful}/${iconSets.length} icon lists successfully`);
        } catch (error) {
            console.error("Material Symbols: Initialisation failed:", error);
        }
    })();

    // Log a styled message to the console
    console.info(
        "%c MATERIAL SYMBOLS                    %c %c 2026.12.30  ",
        '@import url("https://fonts.googleapis.com/css2?family=Roboto");background-color:#1FBEF2;color:#FFFFFF;padding:3px 43px 2px 8px;border-radius:999vh;border:5px solid #1FBEF2;font-family:"Roboto", sans-serif;margin-top:18px',
        '@import url("https://fonts.googleapis.com/css2?family=Roboto");background-color:#FFFFFF;color:#1FBEF2;padding:3px 8px 2px 0;border-radius:999vh 0 0 999vh;border:0;font-family:"Roboto", sans-serif;margin-left:-94px',
        '@import url("https://fonts.googleapis.com/css2?family=Roboto");background-color:#FFFFFF;color:#1FBEF2;padding:3px 9px 2px 0;border-radius:0 999vh 999vh 0;border:0;font-family:"Roboto", sans-serif;margin-left:-1px;margin-bottom:18px'
    );
})();
