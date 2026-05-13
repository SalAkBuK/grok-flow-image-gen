lucide.createIcons();

document.addEventListener('DOMContentLoaded', () => {
    const providerSelect = document.getElementById('provider');
    const generateBtn = document.getElementById('generate-btn');
    const promptInput = document.getElementById('prompt');
    const jsonCookiesInput = document.getElementById('json_cookies');
    const grokAspectGroup = document.getElementById('grok-aspect-group');
    const flowControlsPanel = document.getElementById('flow-controls-panel');
    const grokAspectRatioInput = document.getElementById('grok-aspect-ratio');
    const flowAspectGroup = document.getElementById('flow-aspect-group');
    const flowAspectRatioInput = document.getElementById('flow-aspect-ratio');
    const flowAspectCaption = document.getElementById('flow-aspect-caption');
    const flowCountGroup = document.getElementById('flow-count-group');
    const flowVersionCountInput = document.getElementById('flow-version-count');
    const flowCountCaption = document.getElementById('flow-count-caption');
    const flowModelGroup = document.getElementById('flow-model-group');
    const flowModelSelect = document.getElementById('flow-model');
    const flowModelCaption = document.getElementById('flow-model-caption');
    const flowModelRefreshBtn = document.getElementById('flow-model-refresh-btn');
    const grokAuthSection = document.getElementById('grok-auth-section');
    const flowAuthSection = document.getElementById('flow-auth-section');
    const flowConnectBtn = document.getElementById('flow-connect-btn');
    const flowStatusBtn = document.getElementById('flow-status-btn');
    const flowSaveBtn = document.getElementById('flow-save-btn');
    const flowClearBtn = document.getElementById('flow-clear-btn');
    const providerNote = document.getElementById('provider-note');
    const flowConnectionBadge = document.getElementById('flow-connection-badge');
    const flowBrowserBadge = document.getElementById('flow-browser-badge');
    const flowSessionDetail = document.getElementById('flow-session-detail');
    const flowProjectDetail = document.getElementById('flow-project-detail');
    const resultMeta = document.getElementById('result-meta');
    const resultMetaTitle = document.getElementById('result-meta-title');
    const resultMetaChips = document.getElementById('result-meta-chips');
    let currentFlowStatus = null;
    let currentFlowModels = null;
    let flowModelsRequest = null;
    let lastCompletedRequestKey = '';
    let repeatConfirmationKey = '';
    let repeatConfirmationExpiresAt = 0;

    const uiState = {
        empty: document.getElementById('empty-state'),
        loading: document.getElementById('loading-state'),
        gallery: document.getElementById('generated-gallery'),
        statusBox: document.getElementById('status-message'),
        flowStatusBox: document.getElementById('flow-status-message'),
        loadingTitle: document.getElementById('loading-title'),
        loadingSubtitle: document.getElementById('loading-subtitle'),
        btnText: generateBtn.querySelector('.btn-text'),
        btnIcon: generateBtn.querySelector('.icon-right')
    };

    function setStatus(target, message, isError = false) {
        target.textContent = message;
        target.className = `status-message ${isError ? 'error' : 'success'}`;
        target.classList.remove('hidden');
    }

    function clearStatus(target) {
        target.classList.add('hidden');
        target.textContent = '';
    }

    function setLoading(isLoading) {
        generateBtn.disabled = isLoading || (providerSelect.value === 'flow' && !(currentFlowStatus && currentFlowStatus.connected));

        if (isLoading) {
            uiState.btnText.textContent = 'Generating...';
            uiState.btnIcon.classList.add('spin-icon');
            uiState.loadingTitle.textContent = providerSelect.value === 'grok'
                ? 'Waiting for Grok to finish rendering...'
                : 'Waiting for Flow to render a new asset...';
            uiState.loadingSubtitle.textContent = providerSelect.value === 'grok'
                ? 'This run can take a few minutes.'
                : 'This depends on the saved Flow project and can take several minutes.';

            uiState.empty.classList.add('hidden');
            uiState.gallery.classList.add('hidden');
            resultMeta.classList.add('hidden');
            uiState.loading.classList.remove('hidden');
            clearStatus(uiState.statusBox);
        } else {
            uiState.btnText.textContent = providerSelect.value === 'grok' ? 'Generate With Grok' : 'Generate With Flow';
            uiState.btnIcon.classList.remove('spin-icon');
            uiState.loading.classList.add('hidden');
        }
    }

    function buildRequestKey() {
        const provider = providerSelect.value;
        return JSON.stringify({
            provider,
            prompt: promptInput.value.trim(),
            grokCookies: provider === 'grok' ? jsonCookiesInput.value.trim() : '',
            grokAspect: grokAspectRatioInput.value,
            flowAspect: flowAspectRatioInput.value,
            flowModel: flowModelSelect.value.trim(),
            flowCount: flowVersionCountInput.value.trim()
        });
    }

    function clearRepeatConfirmation() {
        repeatConfirmationKey = '';
        repeatConfirmationExpiresAt = 0;
    }

    function shouldConfirmRepeat(requestKey) {
        const sameAsLast = requestKey && requestKey === lastCompletedRequestKey;
        const withinWindow = Date.now() < repeatConfirmationExpiresAt;
        if (sameAsLast && repeatConfirmationKey === requestKey && withinWindow) {
            clearRepeatConfirmation();
            return false;
        }

        if (sameAsLast) {
            repeatConfirmationKey = requestKey;
            repeatConfirmationExpiresAt = Date.now() + 10000;
            return true;
        }

        clearRepeatConfirmation();
        return false;
    }

    function updateProviderUi() {
        const provider = providerSelect.value;
        const isGrok = provider === 'grok';

        grokAuthSection.classList.toggle('hidden', !isGrok);
        flowAuthSection.classList.toggle('hidden', isGrok);
        grokAspectGroup.classList.toggle('hidden', !isGrok);
        flowControlsPanel.classList.toggle('hidden', isGrok);
        flowAspectGroup.classList.toggle('hidden', isGrok);
        flowCountGroup.classList.toggle('hidden', isGrok);
        flowModelGroup.classList.toggle('hidden', isGrok);
        generateBtn.disabled = !isGrok && !(currentFlowStatus && currentFlowStatus.connected);
        uiState.btnText.textContent = isGrok ? 'Generate With Grok' : 'Generate With Flow';
        providerNote.textContent = isGrok
            ? 'Grok generation is wired end-to-end. Flow now uses a local saved Google session and returns a screenshot of the generated asset.'
            : getFlowProviderNote();

        if (!isGrok && currentFlowStatus && currentFlowStatus.connected && !currentFlowModels) {
            refreshFlowModels(true);
        }

        clearStatus(uiState.statusBox);
        uiState.loading.classList.add('hidden');
        uiState.gallery.classList.add('hidden');
        resultMeta.classList.add('hidden');
        uiState.empty.classList.remove('hidden');
    }

    function renderFlowStatus(status) {
        currentFlowStatus = status;
        const message = status.connected
            ? `Flow connected. ${status.reason}`
            : `Flow not connected. ${status.reason}`;

        setStatus(uiState.flowStatusBox, message, !status.connected);
        renderFlowConnectionCard(status);
        updateFlowActions();

        if (status.connected) {
            refreshFlowModels(true);
        } else {
            clearFlowModels();
        }

        if (providerSelect.value === 'flow') {
            updateProviderUi();
        }
    }

    function renderFlowConnectionCard(status) {
        flowConnectionBadge.textContent = status.connected ? 'Connected' : 'Not Connected';
        flowConnectionBadge.classList.toggle('connected', status.connected);
        flowConnectionBadge.classList.toggle('disconnected', !status.connected);

        flowBrowserBadge.classList.toggle('hidden', false);
        flowBrowserBadge.textContent = status.browserOpen ? 'Chrome Open' : 'Chrome Closed';

        if (status.connected && status.storageStateSaved) {
            flowSessionDetail.textContent = 'Saved Flow session is available for headless generation.';
        } else if (status.browserOpen) {
            flowSessionDetail.textContent = 'Chrome is open for Flow sign-in or project setup. Save the session when ready.';
        } else {
            flowSessionDetail.textContent = 'No reusable Flow session is available yet.';
        }

        if (status.lastProjectUrl) {
            flowProjectDetail.textContent = `Project: ${status.lastProjectUrl}`;
            flowProjectDetail.classList.remove('hidden');
        } else {
            flowProjectDetail.textContent = '';
            flowProjectDetail.classList.add('hidden');
        }
    }

    function updateFlowActions() {
        const status = currentFlowStatus || {
            connected: false,
            browserOpen: false,
            storageStateSaved: false
        };

        flowConnectBtn.textContent = status.connected && !status.browserOpen ? 'Reconnect Flow' : 'Open Flow Sign-In';
        flowSaveBtn.classList.toggle('hidden', !status.browserOpen);
        flowStatusBtn.classList.toggle('hidden', false);
        flowClearBtn.classList.toggle('hidden', !(status.browserOpen || status.storageStateSaved));
        flowModelRefreshBtn.disabled = !status.connected;
    }

    function clearFlowModels() {
        currentFlowModels = null;
        flowModelSelect.innerHTML = '<option value="">Keep Current Flow Model</option>';
        flowAspectRatioInput.innerHTML = '<option value="">Keep Current Flow Aspect</option>';
        flowVersionCountInput.innerHTML = '<option value="">Keep Current Flow Count</option>';
        flowModelSelect.value = '';
        flowAspectRatioInput.value = '';
        flowVersionCountInput.value = '';
        flowModelCaption.textContent = 'Connect Flow to inspect the model list for this account.';
        flowAspectCaption.textContent = 'Refresh Flow settings to load the aspect options for this project.';
        flowCountCaption.textContent = 'Refresh Flow settings to load the available version counts for this project.';
    }

    function renderFlowModels(modelState) {
        currentFlowModels = modelState;
        flowModelSelect.innerHTML = '<option value="">Keep Current Flow Model</option>';
        flowAspectRatioInput.innerHTML = '<option value="">Keep Current Flow Aspect</option>';
        flowVersionCountInput.innerHTML = '<option value="">Keep Current Flow Count</option>';

        for (const model of modelState.availableModels || []) {
            const option = document.createElement('option');
            option.value = model;
            option.textContent = model;
            flowModelSelect.appendChild(option);
        }

        for (const aspect of modelState.availableAspectRatios || []) {
            const option = document.createElement('option');
            option.value = aspect;
            option.textContent = aspect;
            flowAspectRatioInput.appendChild(option);
        }

        for (const count of modelState.availableCounts || []) {
            const option = document.createElement('option');
            option.value = count;
            option.textContent = count;
            flowVersionCountInput.appendChild(option);
        }

        flowModelSelect.value = modelState.currentModel || '';
        flowAspectRatioInput.value = modelState.currentAspectRatio || '';
        flowVersionCountInput.value = modelState.currentCount || '';

        const discoveredCount = (modelState.availableModels || []).length;
        if (discoveredCount > 1) {
            flowModelCaption.textContent = `Detected ${discoveredCount} Flow models for this account. Keep the current one or choose another.`;
        } else if (modelState.currentModel) {
            flowModelCaption.textContent = `Current Flow model: ${modelState.currentModel}. If Flow exposes more for this account later, refresh this list.`;
        } else {
            flowModelCaption.textContent = 'Flow model detection fell back to the current project state.';
        }

        if ((modelState.availableAspectRatios || []).length > 0) {
            flowAspectCaption.textContent = `Flow aspect options for this project: ${(modelState.availableAspectRatios || []).join(', ')}.`;
        } else if (modelState.currentAspectRatio) {
            flowAspectCaption.textContent = `Current Flow aspect: ${modelState.currentAspectRatio}.`;
        } else {
            flowAspectCaption.textContent = 'Flow aspect detection did not find explicit options for this project.';
        }

        if ((modelState.availableCounts || []).length > 0) {
            flowCountCaption.textContent = `Flow version counts for this project: ${(modelState.availableCounts || []).join(', ')}.`;
        } else if (modelState.currentCount) {
            flowCountCaption.textContent = `Current Flow version count: ${modelState.currentCount}.`;
        } else {
            flowCountCaption.textContent = 'Flow version count detection did not find explicit options for this project.';
        }
    }

    function renderResultGallery(imageUrls, provider) {
        uiState.gallery.replaceChildren();
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');

        imageUrls.forEach((imageUrl, index) => {
            const card = document.createElement('figure');
            card.className = 'generated-card';

            const image = document.createElement('img');
            image.src = imageUrl;
            image.alt = `Generated result ${index + 1}`;

            const caption = document.createElement('figcaption');
            const captionText = imageUrls.length > 1 ? `Variation ${index + 1}` : 'Generated result';

            const captionLabel = document.createElement('span');
            captionLabel.textContent = captionText;

            const downloadLink = document.createElement('a');
            downloadLink.className = 'download-link';
            downloadLink.href = imageUrl;
            downloadLink.download = `${provider}-${timestamp}-${index + 1}.png`;
            downloadLink.textContent = 'Download';

            card.appendChild(image);
            caption.appendChild(captionLabel);
            caption.appendChild(downloadLink);
            card.appendChild(caption);
            uiState.gallery.appendChild(card);
        });

        uiState.gallery.classList.remove('hidden');
    }

    function resolveFlowSummaryValue(requestValue, currentValue, emptyLabel) {
        if (requestValue) {
            return requestValue;
        }

        if (currentValue) {
            return `Current (${currentValue})`;
        }

        return emptyLabel;
    }

    function renderResultMeta({ provider, aspectRatio, modelName, versionCount, imageCount }) {
        resultMetaChips.replaceChildren();

        const chips = provider === 'flow'
            ? [
                ['Provider', 'Google Flow'],
                ['Model', resolveFlowSummaryValue(modelName, currentFlowModels?.currentModel, 'Current Flow model')],
                ['Aspect', resolveFlowSummaryValue(aspectRatio, currentFlowModels?.currentAspectRatio, 'Current Flow aspect')],
                ['Versions', resolveFlowSummaryValue(versionCount, currentFlowModels?.currentCount, 'Current Flow count')],
                ['Returned', `${imageCount}`]
            ]
            : [
                ['Provider', 'Grok'],
                ['Aspect', aspectRatio || 'Default'],
                ['Returned', `${imageCount}`]
            ];

        for (const [label, value] of chips) {
            const chip = document.createElement('div');
            chip.className = 'result-chip';

            const labelNode = document.createElement('span');
            labelNode.className = 'result-chip-label';
            labelNode.textContent = `${label}:`;

            const valueNode = document.createElement('span');
            valueNode.textContent = value;

            chip.appendChild(labelNode);
            chip.appendChild(valueNode);
            resultMetaChips.appendChild(chip);
        }

        resultMetaTitle.textContent = 'Latest Run';
        resultMeta.classList.remove('hidden');
    }

    function getFlowProviderNote() {
        if (!currentFlowStatus) {
            return 'Flow uses the isolated Playwright profile. Open Flow sign-in once, save the session, then generate headlessly.';
        }

        if (currentFlowStatus.connected && !currentFlowStatus.browserOpen) {
            return 'Flow is connected and ready for headless generation. You only need to reconnect if the saved Google session expires.';
        }

        if (currentFlowStatus.browserOpen) {
            return 'Finish any Flow sign-in or project navigation in Chrome, then save the session to return to headless generation.';
        }

        return 'Flow uses the isolated Playwright profile. Open Flow sign-in once, save the session, then generate headlessly.';
    }

    async function fetchJson(url, options) {
        const response = await fetch(url, options);
        const contentType = response.headers.get('content-type') || '';
        const isJson = contentType.includes('application/json');
        const payload = isJson ? await response.json() : await response.text();

        if (!response.ok) {
            if (!isJson) {
                if (/Cannot (GET|POST|PUT|DELETE) \//.test(payload)) {
                    throw new Error('The server on port 3000 is running an older build. Restart `node server.js` and reload the page.');
                }

                throw new Error('The server returned HTML instead of JSON. Reload the page and restart `node server.js`.');
            }

            throw new Error(payload.details || payload.error || 'Request failed.');
        }

        if (!isJson) {
            throw new Error('The server returned HTML instead of JSON. Restart `node server.js` and reload the page.');
        }

        return payload;
    }

    async function refreshFlowStatus() {
        try {
            const status = await fetchJson('/api/providers/flow/status');
            renderFlowStatus(status);
        } catch (error) {
            setStatus(uiState.flowStatusBox, error.message, true);
        }
    }

    async function refreshFlowModels(silent = false) {
        if (!currentFlowStatus || !currentFlowStatus.connected) {
            if (!silent) {
                setStatus(uiState.flowStatusBox, 'Connect and save Flow first, then refresh the model list.', true);
            }
            return;
        }

        if (flowModelsRequest) {
            return flowModelsRequest;
        }

        if (!silent) {
            setStatus(uiState.flowStatusBox, 'Inspecting available Flow models...', false);
        }

        flowModelsRequest = (async () => {
            try {
                const data = await fetchJson('/api/providers/flow/models');
                renderFlowModels(data);

                if (!silent) {
                    setStatus(uiState.flowStatusBox, 'Flow models refreshed.', false);
                }
            } catch (error) {
                currentFlowModels = null;
                flowModelSelect.innerHTML = '<option value="">Keep Current Flow Model</option>';
                flowAspectRatioInput.innerHTML = '<option value="">Keep Current Flow Aspect</option>';
                flowVersionCountInput.innerHTML = '<option value="">Keep Current Flow Count</option>';
                flowModelCaption.textContent = 'Flow model detection failed.';
                flowAspectCaption.textContent = 'Flow aspect detection failed.';
                flowCountCaption.textContent = 'Flow version count detection failed.';

                if (!silent) {
                    setStatus(uiState.flowStatusBox, error.message, true);
                }
            } finally {
                flowModelsRequest = null;
            }
        })();

        return flowModelsRequest;
    }

    flowConnectBtn.addEventListener('click', async () => {
        setStatus(uiState.flowStatusBox, 'Opening Flow sign-in browser...', false);

        try {
            const data = await fetchJson('/api/providers/flow/connect', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                }
            });

            renderFlowStatus(data.status);
        } catch (error) {
            setStatus(uiState.flowStatusBox, error.message, true);
        }
    });

    flowStatusBtn.addEventListener('click', refreshFlowStatus);

    flowModelRefreshBtn.addEventListener('click', async () => {
        await refreshFlowModels(false);
    });

    flowSaveBtn.addEventListener('click', async () => {
        setStatus(uiState.flowStatusBox, 'Checking Flow session and saving it locally...', false);

        try {
            const data = await fetchJson('/api/providers/flow/save', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                }
            });

            renderFlowStatus(data.status);
            setStatus(uiState.flowStatusBox, data.message, false);
        } catch (error) {
            setStatus(uiState.flowStatusBox, error.message, true);
        }
    });

    flowClearBtn.addEventListener('click', async () => {
        setStatus(uiState.flowStatusBox, 'Clearing Flow session...', false);

        try {
            await fetchJson('/api/providers/flow/disconnect', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                }
            });

            clearFlowModels();
            await refreshFlowStatus();
        } catch (error) {
            setStatus(uiState.flowStatusBox, error.message, true);
        }
    });

    generateBtn.addEventListener('click', async () => {
        const provider = providerSelect.value;
        const prompt = promptInput.value.trim();
        const aspectRatio = provider === 'flow' ? flowAspectRatioInput.value : grokAspectRatioInput.value;
        const modelName = flowModelSelect.value.trim();
        const versionCount = flowVersionCountInput.value.trim();
        const requestKey = buildRequestKey();

        if (!prompt) {
            setStatus(uiState.statusBox, 'Please provide an image prompt.', true);
            promptInput.focus();
            return;
        }

        let parsedCookies;
        if (provider === 'grok') {
            const jsonCookiesText = jsonCookiesInput.value.trim();
            if (!jsonCookiesText) {
                setStatus(uiState.statusBox, 'Please provide exported Grok/X session cookies.', true);
                jsonCookiesInput.focus();
                return;
            }

            try {
                parsedCookies = JSON.parse(jsonCookiesText);
                if (!Array.isArray(parsedCookies)) {
                    throw new Error('JSON must be an array.');
                }
            } catch (_error) {
                setStatus(uiState.statusBox, 'Invalid JSON for cookies. Paste the full exported cookie array.', true);
                return;
            }
        }

        if (shouldConfirmRepeat(requestKey)) {
            setStatus(uiState.statusBox, 'This is the same request as the last completed run. Click Generate again within 10 seconds to rerun it.', true);
            return;
        }

        setLoading(true);
        uiState.gallery.replaceChildren();
        uiState.gallery.classList.add('hidden');
        resultMeta.classList.add('hidden');

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 190000);

        try {
            const data = await fetchJson('/api/generate', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    provider,
                    prompt,
                    aspectRatio,
                    cookies: parsedCookies,
                    modelName: provider === 'flow' && modelName ? modelName : undefined,
                    versionCount: provider === 'flow' && versionCount ? versionCount : undefined
                }),
                signal: controller.signal
            });

            clearTimeout(timeoutId);

            const imageUrls = Array.isArray(data.imageUrls) && data.imageUrls.length > 0
                ? data.imageUrls
                : [data.imageUrl].filter(Boolean);

            if (imageUrls.length === 0) {
                throw new Error('No image data returned from the server.');
            }

            renderResultGallery(imageUrls, provider);
            renderResultMeta({
                provider,
                aspectRatio,
                modelName,
                versionCount,
                imageCount: imageUrls.length
            });
            setStatus(
                uiState.statusBox,
                imageUrls.length > 1 ? `${imageUrls.length} images generated successfully.` : 'Image generated successfully.'
            );
            lastCompletedRequestKey = requestKey;
            clearRepeatConfirmation();
        } catch (error) {
            if (error.name === 'AbortError') {
                setStatus(
                    uiState.statusBox,
                    provider === 'grok'
                        ? 'Generation timed out after a few minutes. Grok may be overloaded or asking for a captcha.'
                        : 'Flow generation timed out. Keep the saved Flow session fresh and confirm the target project opens correctly.',
                    true
                );
            } else {
                setStatus(uiState.statusBox, error.message, true);
            }

            uiState.empty.classList.remove('hidden');
            resultMeta.classList.add('hidden');
        } finally {
            clearTimeout(timeoutId);
            setLoading(false);
        }
    });

    providerSelect.addEventListener('change', updateProviderUi);

    promptInput.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            generateBtn.click();
        }
    });

    [
        providerSelect,
        promptInput,
        jsonCookiesInput,
        grokAspectRatioInput,
        flowAspectRatioInput,
        flowModelSelect,
        flowVersionCountInput
    ].forEach(element => {
        element.addEventListener('input', clearRepeatConfirmation);
        element.addEventListener('change', clearRepeatConfirmation);
    });

    updateProviderUi();
    updateFlowActions();
    refreshFlowStatus();
});
