window.StocklineAuth = (() => {
    const CONFIG = {
        clientId:
            "917773140613-jp0h7rt35mnkpfhrl2i66e6d7r2i2tpa.apps.googleusercontent.com",

        deploymentId: "AKfycbxF07I0aJJB5yrpd5EUMprFw2dpHb14wLuRvxD1wlfJG5Aus620nHfQOlEv1UumRREi",

        storageKey: "stockline.googleOAuthSession",

        // Replace or extend this list using the inventory script's
        // Project OAuth Scopes.
        scopes: [
            "https://www.googleapis.com/auth/spreadsheets"
        ]
    };

    let client = null;
    let accessToken = null;
    let expiresAt = 0;
    let initialized = false;
    let initializationStarted = false;
    let expirationTimer = null;

    const waiters = [];

    const overlay = () =>
        document.getElementById("google-auth-overlay");

    const message = () =>
        document.getElementById("google-auth-message");

    const button = () =>
        document.getElementById("google-authorize");

    const page = () =>
        document.getElementById("stockline-page");

    function isCurrent() {
        return Boolean(accessToken) && Date.now() < expiresAt;
    }

    function clearStorage() {
        try {
            localStorage.removeItem(CONFIG.storageKey);
        } catch {
            // The page can still authorize without persistent storage.
        }
    }

    function showAuthorization(text) {
        page().inert = true;
        overlay().hidden = false;

        message().textContent =
            text || "Authorize with Google to access your inventory.";

        button().disabled = !initialized;

        // Modal dialogs occupy the browser's top layer.
        // Close them so they do not cover the authorization overlay.
        document
            .querySelectorAll("#stockline-page dialog[open]")
            .forEach(dialog => dialog.close());
    }

    function invalidate(text) {
        accessToken = null;
        expiresAt = 0;

        clearTimeout(expirationTimer);
        clearStorage();
        showAuthorization(text);
    }

    function save() {
        try {
            localStorage.setItem(
                CONFIG.storageKey,
                JSON.stringify({
                    accessToken,
                    expiresAt,
                    clientId: CONFIG.clientId,
                    scopes: CONFIG.scopes.join(" ")
                })
            );
        } catch {
            // Authorization works, but will not persist across reloads.
        }
    }

    function restore() {
        try {
            const saved = JSON.parse(
                localStorage.getItem(CONFIG.storageKey) || "null"
            );

            if (
                !saved ||
                typeof saved.accessToken !== "string" ||
                !saved.accessToken ||
                !Number.isFinite(saved.expiresAt) ||
                saved.expiresAt <= Date.now() ||
                saved.clientId !== CONFIG.clientId ||
                saved.scopes !== CONFIG.scopes.join(" ")
            ) {
                return false;
            }

            accessToken = saved.accessToken;
            expiresAt = saved.expiresAt;

            return true;
        } catch {
            return false;
        }
    }

    function enablePage() {
        if (!isCurrent()) {
            invalidate("Your Google connection expired. Authorize again.");
            return;
        }

        overlay().hidden = true;
        page().inert = false;
        button().disabled = false;

        clearTimeout(expirationTimer);

        expirationTimer = setTimeout(() => {
            invalidate("Your Google connection expired. Authorize again.");
        }, Math.max(0, expiresAt - Date.now()));

        const pending = waiters.splice(0);
        pending.forEach(resolve => resolve());
    }

    function initialize() {
        if (initializationStarted) return;
        initializationStarted = true;

        try {
            client = google.accounts.oauth2.initTokenClient({
                client_id: CONFIG.clientId,
                scope: CONFIG.scopes.join(" "),

                callback: response => {
                    if (response.error) {
                        invalidate(
                            "Authorization failed: " +
                            (response.error_description || response.error)
                        );
                        return;
                    }

                    if (
                        !google.accounts.oauth2.hasGrantedAllScopes(
                            response,
                            ...CONFIG.scopes
                        )
                    ) {
                        invalidate(
                            "Please approve all required permissions."
                        );
                        return;
                    }

                    const lifetime = Number(response.expires_in);

                    if (
                        !response.access_token ||
                        !Number.isFinite(lifetime) ||
                        lifetime <= 60
                    ) {
                        invalidate(
                            "Google returned an unusable token. Try again."
                        );
                        return;
                    }

                    accessToken = response.access_token;
                    expiresAt =
                        Date.now() + lifetime * 1000 - 60000;

                    save();
                    enablePage();
                },

                error_callback: error => {
                    invalidate(
                        "Authorization could not finish: " + error.type
                    );
                }
            });

            initialized = true;

            button().addEventListener("click", () => {
                button().disabled = true;

                message().textContent =
                    "Waiting for Google authorization…";

                try {
                    client.requestAccessToken({ prompt: "" });
                } catch (error) {
                    invalidate(
                        "Unable to start authorization: " + error.message
                    );
                }
            });

            if (restore()) {
                enablePage();
            } else {
                invalidate();
            }
        } catch (error) {
            showAuthorization(
                "Unable to initialize Google authorization: " +
                error.message
            );
        }
    }

    function libraryFailed() {
        showAuthorization(
            "Unable to load Google authorization. Reload the page to retry."
        );
    }

    async function ready() {
        while (!isCurrent()) {
            if (initialized) {
                invalidate("Authorize with Google to continue.");
            }

            await new Promise(resolve => waiters.push(resolve));
        }
    }

    async function run(functionName, ...parameters) {
        if (
            !CONFIG.deploymentId ||
            CONFIG.deploymentId === "PASTE_INVENTORY_API_DEPLOYMENT_ID"
        ) {
            throw new Error(
                "Set the inventory API deployment ID in google-auth.js."
            );
        }

        await ready();

        const response = await fetch(
            "https://script.googleapis.com/v1/scripts/" +
            encodeURIComponent(CONFIG.deploymentId) +
            ":run",
            {
                method: "POST",

                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    "Content-Type": "application/json"
                },

                body: JSON.stringify({
                    function: functionName,
                    parameters
                })
            }
        );

        if (response.status === 401) {
            invalidate(
                "Google rejected the saved connection. Authorize again."
            );

            throw new Error(
                "Reconnect Google, then retry the action."
            );
        }

        const result = await response.json();

        if (!response.ok || result.error) {
            const executionError = result.error?.details?.find(
                detail => detail.errorMessage
            );

            throw new Error(
                executionError?.errorMessage ||
                result.error?.message ||
                `Request failed: ${response.status}`
            );
        }

        return result.response?.result;
    }

    return {
        initialize,
        libraryFailed,
        ready,
        run,
        isCurrent
    };
})();