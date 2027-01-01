<template>
  <div
    ref="paneRoot"
    class="chat-workspace"
    :class="{ 'mobile-sessions-open': mobileSidebarOpen, 'is-draft': !activeSessionId, 'is-embedded': embedded, 'is-managed': managed, 'mobile-chat': mobileLayout }"
  >
    <button v-if="!embedded && !managed" class="mobile-sessions-toggle btn btn-sm" :aria-expanded="mobileSidebarOpen" aria-controls="sessions-sidebar" @click="mobileSidebarOpen = !mobileSidebarOpen">{{ t('Folders') }}</button>
    <button v-if="!embedded && !managed && mobileSidebarOpen" class="mobile-sidebar-backdrop" :aria-label="t('Close folders')" @click="mobileSidebarOpen = false" />
    <FoldersSidebar
      v-if="!embedded && !managed"
      :api-base="apiBase"
      :sessions="allSessions"
      :active-session-id="childSessionId || activeSessionId"
      :draft-folder-id="draft.folder?.id"
      :remote-folders="(installation.mode === 'main' || installation.mainWorkspace === true)"
      :collapsed="collapsedSessions"
      :stages="displayedSessionStages"
      :sessions-loading="sessionsLoading"
      :sessions-error="sessionsError"
      @select="requestSession($event); mobileSidebarOpen = false"
      @delete="deleteSession"
      @toggle="toggleCollapse"
      @reload="loadSessionList"
      @automation="router.push(automationChatLocation(projectId || liveProjectId(apiBase), $event))"
      @scratch="createNewWebChat"
      @remote="createNewWebChat(undefined, true, true)"
      @draft="createNewWebChat"
    />

    <FileWorkbench ref="workbench" :api-base="apiBase" :session-id="activeSessionId" :primary-selected-owner="selectedOwner" :conversation-title="activeSessionId ? conversationTitle : t('New conversation')" :folder-id="activeSessionId ? activeSession?.folderId : draft.folder?.id"
      :touched-folder-ids="activeSessionId ? activeTouchedFolderIds : undefined"
      :project-id="projectId" :knowledge-request="knowledgeRequest" :knowledge-enabled="!embedded"
      :inspection="inspection" :project-navigation-enabled="!embedded" :primary-activity="conversationTabActivity"
      :context-key="fileContextKey" :explorer-enabled="!embedded && (!activeSessionId || !!currentWorkdir || expectedHome)" :remote="remoteConversation"
      :active="visible && (inspection || ['chat', 'project-board', 'project-workflows', 'project-settings', 'agents'].includes(String(route.name)))" :keyboard-active="keyboardActive && conversationFocused" :draft="!activeSessionId"
      :editable-conversation="canStartTurn"
      :composer-height="composerVisible ? dockHeight : 0" :can-quote="canQuoteSelection" :style="{ '--composer-height': `${composerVisible ? dockHeight : 0}px` }"
      @quote="quoteSelection" @conversation-visible="conversationDocumentVisible = $event"
      @conversation-closed="emit('closed')"
      @knowledge-navigation="knowledgeNavigation"
      @project-navigation="(tab, documentKey) => emit('project-navigation', tab, documentKey)"
      @image-context="handleImageContext" @image-busy="handleImageBusy">
    <template #actions><slot name="pane-actions" /></template>
    <template #mobile-actions="{ close, trigger }">
      <button data-actions-trigger @click="close(); nextTick(toggleActions)"><span class="i-lucide-terminal w-4 h-4" aria-hidden="true" />{{ t('Actions') }}<span v-if="runningActionsCount > 0" class="actions-running-chip">{{ runningActionsCount }}</span></button>
      <template v-if="activeSessionId">
        <button v-if="conversationDocumentVisible" @click="close(); nextTick(() => conversationSearch?.show())">{{ t('Search conversation') }}</button>
        <button v-if="sessionReadable" aria-haspopup="dialog" @click="close(); nextTick(() => openDiagnosis(trigger))"><span class="i-lucide-activity w-4 h-4" aria-hidden="true" />{{ t('Diagnosis') }}</button>
        <button @click="close(); showMobileSessionDetails()">{{ t('Session details') }}</button>
        <button @click="close(); renameMobileSession()">{{ t('Rename session') }}</button>
        <button v-if="embedded && executionParent" @click="close(); inspectExecution(executionParent.sessionId)">{{ t('Back to owning execution') }}</button>
        <details v-if="historyMarkers.length && conversationDocumentVisible" class="mobile-history">
          <summary>{{ t('Message history') }}</summary>
          <MessageHistoryRail list :entries="historyMarkers" :index-at-offset="historyIndexAtOffset" :container="messagesContainer" :reveal="revealHistoryIndex" :active="visible && chatRouteActive" @navigate="takeOverReading(); browseHistory(); close()" />
        </details>
      </template>
    </template>
    <!-- Chat area -->
    <div class="chat-panel" :class="{ 'is-draft': !activeSessionId, 'mobile-chat': mobileLayout, 'is-embedded': embedded }">
      <slot name="notice" />
      <DraftHeading v-if="!activeSessionId" :project-name="projectName">
        <template v-if="installation.mode === 'main' || installation.mainWorkspace === true" #default>
          <ExecutionLocationSelector ref="executionLocationSelector" :empty-label="t('Execution location')" show-shortcuts :folder-sessions="allSessions"
            :api-base="apiBase" :project-id="projectId || liveProjectId(apiBase)" :selected="draftRemote" :folder="draft.folder"
            :disabled="preparingSend || pickingContext || savingSettings" @select="selectExecutionLocation" />
        </template>
      </DraftHeading>
      <!-- Draft documents use FileWorkbench's outer document scroller. -->
      <template v-if="activeSessionId">
        <div v-show="!mobileLayout || previousPhysicalId || viewingPhysicalId || automationConversation" class="conversation-heading-row">
          <button v-if="embedded && executionParent" class="btn btn-sm" :aria-label="t('Back to owning execution')" @click="inspectExecution(executionParent.sessionId)">
            <span class="i-lucide-arrow-left w-3.5 h-3.5" aria-hidden="true" />
          </button>
          <SessionHeading v-show="!mobileLayout" ref="sessionHeading" :key="activeSessionId" :api-base="apiBase" :session-id="activeSessionId"
            :name="conversationTitle" :run-title="dedicatedRunTitle(activeSession)" :project-name="projectName" :topic="activeSession?.topic" :physical-id="viewingPhysicalId" :revision="detailsRevision" :turn-revision="turnRevision"
            :hide-focus="hideRunFocus" :can-rename="true" @renamed="loadSessionList()"
            :active="visible && chatRouteActive && !!activeSession" @workdir="currentWorkdir = $event" />
          <SegmentNavigation v-if="previousPhysicalId || viewingPhysicalId || automationConversation" :has-previous="viewingPhysicalId ? !!previousPhysicalId : canLoadOlder || !!automationConversation?.hasPrevious.value"
            :historical="!!viewingPhysicalId || !!automationConversation?.historical.value" :busy="loadingHistory || !!automationConversation?.loading.value" @previous="viewPreviousSegment"
            @next="viewNextSegment" @current="goBackToCurrentSegment">
            <ConversationHistoryMenu :api-base="apiBase" :session-id="activeSessionId" :physical-id="viewingPhysicalId" :automation="automationConversation" @select="selectHistorySegment" />
          </SegmentNavigation>
          <button v-if="sessionReadable" class="conversation-actions conversation-diagnosis" type="button" aria-haspopup="dialog" @click="openDiagnosis($event.currentTarget as HTMLElement)"><span class="i-lucide-activity w-4 h-4" aria-hidden="true" />{{ t('Diagnosis') }}</button>
          <button ref="actionsTrigger" data-actions-trigger class="conversation-actions" type="button" :aria-expanded="actionsOpen" @click="toggleActions"><span class="i-lucide-terminal w-4 h-4" aria-hidden="true" />{{ t('Actions') }}<span v-if="runningActionsCount > 0" class="actions-running-chip">{{ runningActionsCount }}</span></button>
          <button class="conversation-find" type="button" :aria-label="t('Search conversation')" aria-keyshortcuts="Control+F Meta+F"
            :title="t('Search conversation (Ctrl+F / Cmd+F)')" @click="conversationSearch?.show()">
            <span class="i-lucide-search w-4 h-4" aria-hidden="true" />
          </button>
        </div>
        <DiagnosisDialog v-if="diagnosisOpen && diagnosisAvailable" :return-focus="diagnosisTrigger" @close="closeDiagnosis">
          <p v-if="diagnosisNavigation.error.value" class="composer-error" role="alert">{{ diagnosisNavigation.error.value }}</p>
          <SessionDiagnosis :id-prefix="embedded || managed ? paneId : undefined"
            :section="diagnosisNavigation.section.value" @update:section="diagnosisNavigation.selectSection" @open-prompt="closeDiagnosis"
            :api-base="apiBase" :session-id="activeSessionId" :physical-id="viewingPhysicalId"
            :active="sessionReadable" :can-read-trace="true"
            :working="sessionWorking" :project-id="projectId" :compaction-summary="compactionSummary" />
        </DiagnosisDialog>
        <AutomationConversationInfo v-if="automationConversation" :conversation="automationConversation" />
        <QuickActionsOverlay v-if="actionsOpen" :api-base="apiBase" :project-id="projectId || liveProjectId(apiBase)" :active="paneActive" :can-write="true" @close="closeActions(true)" />
        <ConversationSearch ref="conversationSearch" :container="messagesContainer"
          :active="paneActive && conversationDocumentVisible && chatRouteActive && !diagnosisOpen"
          :keyboard-active="keyboardActive && conversationFocused" :context-key="fileContextKey" :live-entries="liveSearchEntries"
          :load-entries="loadSearchEntries" :reveal-match="revealSearchMatch"
          @update:open="searchVisibilityChanged" @query-change="clearSearchHighlights" />

        <!-- Messages -->
        <div :id="domId('conversation-panel')" class="chat-history" :class="{ 'has-history-rail': !mobileLayout }" role="region" :aria-label="t('Conversation history')" :aria-busy="loadingHistory">
        <div ref="messagesContainer" class="chat-messages" tabindex="-1" @click="openConversationLink" @keydown="previewImageKeydown" @scroll="trackHistoryScroll" @wheel.passive="historyWheel" @touchmove.passive="takeOverReading">
          <ChannelGroupContext v-if="/^(qq:|feishu:|bot:)/.test(activeSessionId) && !viewingPhysicalId" :key="activeSessionId" :api-base="apiBase" :project-id="projectId || liveProjectId(apiBase)" :group-key="activeSession?.channelAddress ? serviceGroupKey(activeSession.channelAddress) : undefined" :session-id="activeSessionId" :active="visible && chatRouteActive" />
          <ChannelInboxNotice v-if="activeSession?.channelSource" :source="activeSession.channelSource" />
          <div class="chat-message-list">
          <AutomationDiscussionLink v-if="discussion && isDirectChat" :link="discussion" :delivery-unknown="replyState?.deliveryUnknown" original @open="openDiscussion(discussion, true)" />
          <div v-if="!viewingPhysicalId && (currentHistoryStart > 0 || oldestPhysicalId)" class="timeline-older">
            <button v-if="canLoadOlder || loadingHistory" type="button" :disabled="loadingHistory" @click="takeOverReading(); prependOlderSegment()">{{ loadingHistory ? t('Loading older messages…') : t('Load older messages') }}</button>
            <p v-else class="timeline-limit">{{ t('History window limit reached. Use history navigation to read earlier segments.') }}</p>
            <span v-if="loadingHistory" class="sr-only" role="status">{{ t('Loading older messages…') }}</span>
          </div>
          <section v-if="mobilePreview?.length" class="saved-preview">
            <p role="status">{{ t('Saved preview · Loading conversation…') }}</p>
            <article v-for="(line, index) of mobilePreview" :key="index">
              <header>{{ line.role === 'user' ? t('User message') : t('Assistant message') }}</header>
              <div dir="auto">{{ line.text }}</div>
            </article>
          </section>
          <ConversationSkeleton v-else-if="loadingHistory && messages.length === 0"
            :active="visible && conversationDocumentVisible && chatRouteActive" />
          <div v-else-if="!loadingHistory && messages.length === 0 && !runResult && !composerError && !hasPreview" class="conversation-empty">{{ isExecution ? t('No execution trace yet.') : channelConversation ? t('Messages from this channel will appear here.') : canStartTurn ? t('No messages yet. Send one below.') : t('No messages yet.') }}</div>
          <p v-if="embedded && sessionsError" class="composer-error" role="alert">{{ sessionsError }}</p>
          <p v-if="composerError && (viewingPhysicalId || !isDirectChat)" class="composer-error" role="alert">{{ composerError }}</p>
          <details v-if="(!loadingHistory || messages.length > 0) && unlinkedExecutions.length" class="unlinked-executions history-disclosure">
            <summary><span class="history-chevron i-lucide-chevron-right" aria-hidden="true" /><span>{{ t('Other execution traces') }}</span><span class="history-count">{{ unlinkedExecutions.length }}</span></summary>
            <div class="history-executions">
              <p>{{ t('These executions have no matching tool call in this loaded history.') }}</p>
              <ul>
                <li v-for="execution in unlinkedExecutions" :key="execution.sessionId">
                  <button type="button" class="history-execution" @click="inspectExecution(execution.sessionId)">
                    <span class="history-execution-label">{{ execution.label }}</span>
                    <span class="i-lucide-arrow-up-right" aria-hidden="true" />
                  </button>
                </li>
              </ul>
            </div>
          </details>
          <Virtualizer v-if="allPresentationRows.length" ref="virtualizer" :key="historyContext" class="history-virtualizer"
            :data="allPresentationRows" :scroll-ref="messagesContainer" :start-margin="startMargin" :shift="shift"
            :item-size="104" :buffer-size="560" :keep-mounted="keepMounted" @resize="resizeHistory" v-slot="{ item: { msg, idx } }">
          <HistoryRow :key="historyRowKey({ msg, idx })">
          <div class="chat-message-entry" v-reply-read="replyReadTarget(msg)" :data-search-message-idx="idx" :data-timeline-key="msg.timelineKey" :data-history-row-key="historyRowKey({ msg, idx })">
            <div v-if="unreadBoundary && !viewingPhysicalId && isReplyAt(msg, unreadBoundary)" class="unread-divider" role="separator" :aria-label="t('Unread replies')">{{ t('Unread replies') }}</div>
            <AutomationResultMessage v-if="runResult?.replaceIndex === idx" :key="runResult.key" :result="runResult" :render-content="renderMarkdown" />
            <div v-else-if="automationConversation?.automation.value?.source === 'system' && !backgroundProcess(msg) && (msg.role === 'user' || (msg.role === 'assistant' && !msg.event && !!msg.content))"
              class="chat-bubble automation-bubble" :class="msg.role === 'user' ? 'chat-user' : 'chat-assistant'" :data-msg-idx="idx"
              role="article" :aria-label="t(msg.role === 'user' ? 'User message' : 'Assistant message')">
              <AutomationPayload class="chat-content" :source="msg.content" :input="msg.role === 'user'" :automation-id="automationConversation?.automation.value?.id" />
              <div class="chat-footer"><MessageTimestamp :timestamp="msg.timestamp" /></div>
            </div>
            <CommandResult v-else-if="msg.commandReceipt" :receipt="msg.commandReceipt">
              <MarkdownContent class="prose" :text="msg.content" :render-content="renderMarkdown" />
            </CommandResult>
            <ExecutionMessage v-else-if="inlineExecutions.entries.has(idx)" :execution="inlineExecutions.entries.get(idx)!"
              :selected="childSessionId === inlineExecutions.entries.get(idx)!.sessionId"
              @inspect="inspectExecution" @interact="clearSelection">
              <MarkdownContent v-if="inlineExecutions.entries.get(idx)!.output" class="chat-content prose" :text="inlineExecutions.entries.get(idx)!.output!" :render-content="renderMarkdown" />
            </ExecutionMessage>
            <MessageAction v-else-if="messageActions.entries.has(idx)" :message="messageActions.entries.get(idx)!"
              :running="streaming && !viewingPhysicalId" @inspect="inspectExecution" @interact="clearSelection">
              <MarkdownContent class="chat-content prose" :text="messageActions.entries.get(idx)!.content" :render-content="renderMarkdown" />
            </MessageAction>
            <InlineAskRound v-else-if="askRounds.entries.has(idx)" :round="askRounds.entries.get(idx)!"
              :editable="canEditAskRound(askRounds.entries.get(idx)!)" :drafts="inlineDraft?.answers ?? []" :target="inlineDraft?.focused ?? -1"
              :busy="submissionBusy || pastingFiles || pickingContext || imageEditsBusy.size > 0" :loading="yieldQuestion?.loading"
              :error="yieldQuestion?.roundError" :deadline="inlineAsk ? yieldDeadlineText(inlineAsk, 0) : undefined" :composer-id="domId('message-input')" :render-content="renderMarkdown"
              :api-base="apiBase" :session-id="activeSessionId" :workdir="currentWorkdir" :data-msg-idx="idx"
              @choose="(question, option) => chooseInlineOption(askRounds.entries.get(idx)!.requestId, question, option)"
              @custom="focusInlineQuestion(askRounds.entries.get(idx)!.requestId, $event)" @submit="submitStagedInlineAnswers(askRounds.entries.get(idx)!.requestId)" @refresh="yieldQuestion?.refresh()"
              @preview="openImagePreview" @open="workbench?.openLinkedFile($event)" />
            <InputQuestion v-else-if="inputQuestions.entries.has(idx)" :entry="inputQuestions.entries.get(idx)!"
              :api-base="apiBase" :session-id="activeSessionId" :workdir="currentWorkdir" :data-msg-idx="idx"
              @preview="openImagePreview" @open="workbench?.openLinkedFile($event)" @interact="clearSelection" />
            <ToolActivityGroup v-else-if="msg.liveView === 'preparing' || toolActivity.has(idx)" :batch="toolActivity.get(idx) ?? pendingBatch" :render-content="renderMarkdown" :preview-image="openImagePreview"
              :api-base="apiBase" :session-id="activeSessionId" :workdir="currentWorkdir"
              :anchor="idx" :disclosure="toolDisclosure(historyRowKey({ msg, idx }))"
              :generation-feed="liveGroup(idx, msg) ? generationFeed : undefined"
              :default-open="liveGroup(idx, msg) || latestActiveGroup(idx)"
              :running="runningGroup(idx)" :source-for-event="sourceForEvent" @inspect="inspectExecution"
              @open="workbench?.openLinkedFile($event)"
              @interact="clearSelection" />
            <template v-else-if="backgroundProcess(msg) || msg.event === 'tool_call' || msg.event === 'tool_result' || (!msg.liveView && msg.role === 'assistant' && !msg.event && !msg.content.trim() && !msg.media?.length && !msg.isError && !msg.isSummary && !msg.sessionSource)" />
            <!-- System event (not a user message) -->
            <ConversationEvent v-else-if="msg.role === 'user' && msg.isSystemEvent && msg.eventMeta"
              :data-msg-idx="idx" :current-session-id="activeSessionId"
              :meta="msg.eventMeta" :content="msg.content" :timestamp="msg.timestamp" :source="sourceForEvent(msg.eventMeta)"
              :selected="childSessionId === eventSourceSession(msg.eventMeta)"
              @inspect="inspectExecution" @interact="clearSelection">
              <MarkdownContent v-if="msg.content" class="chat-content prose" :text="msg.content" :render-content="renderMarkdown" />
            </ConversationEvent>
            <!-- Compaction summary (previous conversation context) -->
            <ConversationSummary v-else-if="msg.isSummary" :content="msg.content"
              :render-content="renderMarkdown" @interact="clearSelection" />
            <!-- User-facing messages: trigger provenance does not determine the recipient. -->
            <template v-else>
            <ReasoningItem v-if="msg.role === 'assistant' && (msg.reasoningContent || msg.reasoningText || '').trim()"
              :text="msg.reasoningContent || msg.reasoningText || ''" :render-content="renderMarkdown"
              :open="expandedThinking.has(idx)" @update:open="setThinkingExpanded(idx, $event)" @interact="clearSelection" />
            <GenerationPreview v-if="msg.liveView === 'draft' && previewSummary" :feed="generationFeed" summary />
            <component v-if="msg.liveView !== 'draft' || previewText" :is="msg.sessionSource ? SessionMessageDisclosure : 'div'"
              :aria-busy="msg.liveView === 'draft' || undefined"
              v-bind="msg.sessionSource ? {
                title: msg.assignment ? t('Delegated task') : sessionMessageTitle(msg.sessionSource),
                recipient: sessionMessageSourceLabel(msg.sessionSource, allSessions),
                sessionId: msg.sessionSource.id,
                timestamp: msg.timestamp,
              } : {}"
              :data-msg-idx="idx"
              :class="[
                msg.sessionSource ? 'chat-session' : msg.role === 'user' ? 'chat-bubble chat-user' : 'chat-bubble chat-assistant',
                msg.delivery && `chat-delivery-${msg.delivery}`,
              ]"
              :data-reveal-disabled="msg.delivery ? '' : undefined"
              @inspect="inspectExecution" @interact="clearSelection"
              :role="msg.sessionSource ? undefined : 'article'"
              :aria-label="msg.sessionSource ? t('{value1} from {value2}', { value1: msg.assignment ? t('Delegated task') : sessionMessageTitle(msg.sessionSource), value2: sessionMessageSourceLabel(msg.sessionSource, allSessions) }) : msg.role === 'user' ? (msg.senderName ? t('Message from {senderName}', { senderName: msg.senderName }) : t('User message')) : t('Assistant message')"
            >
              <GenerationPreview v-if="msg.liveView === 'draft'" :feed="generationFeed" />
              <template v-else>
              <div v-if="msg.reportStatus" class="team-report-status" :data-status="msg.reportStatus">
                <span :class="msg.reportStatus === 'passed' ? 'i-lucide-check-check' : msg.reportStatus === 'submitted' ? 'i-lucide-file-check' : 'i-lucide-circle-alert'" aria-hidden="true" />
                {{ memberReportLabel(msg.reportStatus) }}
              </div>
              <div v-if="!msg.sessionSource && msg.role === 'user' && msg.senderName" class="chat-sender">{{ msg.senderName }}</div>
              <template v-for="(part, partIndex) in msg.attachmentBody.parts ?? [msg.attachmentBody]" :key="partIndex">
                <MarkdownContent v-if="part.text" class="chat-content prose" :text="part.text" :render-content="renderMarkdown" />
                <MessageAttachments v-if="part.paths.length" :paths="part.paths" :html-canvas="msg.role === 'assistant'" :api-base="apiBase" :session-id="activeSessionId" :workdir="currentWorkdir" @preview="openImagePreview" @open="workbench?.openLinkedFile($event)" />
              </template>
              <div
                v-if="!desktop && canStartTurn && !lastTurnRealtime && isErrorMessage(msg) && idx === messages.length - 1 && !requestBusy && !currentRecovery"
                class="retry-row"
              >
                <button class="btn btn-sm retry-btn" :disabled="!!providerNotice" @click="retryLastRequest"><span class="i-lucide-rotate-ccw w-3.5 h-3.5" aria-hidden="true" /> {{ t('Retry') }}</button>
              </div>
              <div
                v-if="!memberChat && followUpOptions(msg)"
                class="ask-options"
                role="group"
                :aria-label="t('Suggested follow-ups')"
              >
                <button
                  v-for="option in followUpOptions(msg)"
                  :key="option"
                  type="button"
                  class="ask-option reveal-border"
                  draggable="true"
                  :disabled="!followUpOptionsFor(idx) || submissionBusy || pastingFiles || pickingContext || imageEditsBusy.size > 0"
                  @dragstart="handleFollowUpOptionDragStart($event, option)"
                  @click="chooseFollowUpOption(option)"
                >{{ option }}</button>
              </div>
              <div class="chat-footer">
              <span v-if="sendNow && waitingInput(msg) && sendNow.states.get(msg.requestId) === 'stale'" class="chat-delivery-label" role="status">{{ t('This message is no longer waiting.') }}</span>
              <span v-else-if="msg.delivery" class="chat-delivery-label" role="status">
                {{ deliveryLabel(msg.delivery) }}
                <span v-if="msg.delivery === 'failed' && msg.imageFailure" class="block">{{ imageFailureLabel(msg.imageFailure) }}</span>
              </span>
              <button v-if="msg.delivery === 'failed' && msg.imageFailure && canStartTurn && !inspection"
                type="button" class="send-now" :disabled="!canRetryDelivery" @click.stop="retryDelivery(msg)">{{ t('Retry') }}</button>
              <template v-if="sendNow && waitingInput(msg) && sendNow.states.get(msg.requestId) !== 'stale'">
                <HoverInfo :text="t('Interrupt the current turn and handle this message first without sending a duplicate.')" v-slot="{ triggerProps }">
                  <button v-bind="triggerProps" type="button" class="send-now"
                    :disabled="sendNow.states.has(msg.requestId) && sendNow.states.get(msg.requestId) !== 'error'"
                    @click.stop="sendWaitingInput(msg)"
                  >{{ t('Send immediately') }}</button>
                </HoverInfo>
                <span v-if="sendNow.states.get(msg.requestId) === 'error'" class="composer-error" role="alert">{{ t('Could not send immediately. Check the message status and retry.') }}</span>
              </template>
              <div v-if="msg.usage" class="usage-info">
                <span class="usage-badge">{{ formatNumber(msg.usage.promptTokens) }} {{ t('prompt') }}</span>
                <span class="usage-badge">{{ formatNumber(msg.usage.completionTokens) }} {{ t('completion') }}</span>
                <span class="usage-badge total">{{ formatNumber(msg.usage.totalTokens) }} {{ t('total') }}</span>
                <span v-for="cost in msg.usage.costs" :key="cost.currency" class="usage-badge usage-cost" :title="t('Estimated cost, not a bill. Plan allowances and discounts may differ.')"><span class="i-lucide-coins" aria-hidden="true" />{{ formatUsageCost(cost) }}</span>
              </div>
              <div class="chat-footer-actions">
                <MessageTimestamp v-if="!msg.sessionSource" :timestamp="msg.timestamp" />
                <MessageCopyActions v-if="msg.role === 'assistant' && msg.attachmentBody.text" :text="msg.attachmentBody.text" :render-content="renderMarkdown" />
              </div>
              </div>
              </template>
            </component>
            </template>
            <IoRequestCard v-for="run in ioAfter.get(idx)" :key="run.id" :run="run" :base="apiBase" />
          </div>
          </HistoryRow>
          </Virtualizer>
          <AutomationResultMessage v-if="runResult && runResult.replaceIndex === undefined" v-reply-read="pendingFailure" :key="runResult.key" :result="runResult" :render-content="renderMarkdown" />
          <AutomationDiscussionLink v-if="discussion && publishedRun" :link="discussion" :delivery-unknown="replyState?.deliveryUnknown" :draft="replyState?.draft" @open="openDiscussion(discussion)" />
          <InlineAskRound v-for="round in askRounds.unlinked" :key="round.requestId" :round="round"
              :editable="canEditAskRound(round)" :drafts="inlineDraft?.answers ?? []" :target="inlineDraft?.focused ?? -1"
              :busy="submissionBusy || pastingFiles || pickingContext || imageEditsBusy.size > 0" :loading="yieldQuestion?.loading"
              :error="yieldQuestion?.roundError" :deadline="inlineAsk ? yieldDeadlineText(inlineAsk, 0) : undefined" :composer-id="domId('message-input')" :render-content="renderMarkdown"
              :api-base="apiBase" :session-id="activeSessionId" :workdir="currentWorkdir"
              @choose="(question, option) => chooseInlineOption(round.requestId, question, option)"
              @custom="focusInlineQuestion(round.requestId, $event)" @submit="submitStagedInlineAnswers(round.requestId)" @refresh="yieldQuestion?.refresh()"
              @preview="openImagePreview" @open="workbench?.openLinkedFile($event)" />
          <InputQuestion v-if="inputQuestions.unlinked" :entry="inputQuestions.unlinked"
            :api-base="apiBase" :session-id="activeSessionId" :workdir="currentWorkdir"
            @preview="openImagePreview" @open="workbench?.openLinkedFile($event)" @interact="clearSelection" />
          <IoRequestCard v-for="run in ioAfter.get(-1)" :key="run.id" :run="run" :base="apiBase" />
          <details v-if="ioEarlier.length" class="unlinked-executions">
            <summary>{{ t('Earlier captures ·') }} {{ ioEarlier.length }}</summary>
            <IoRequestCard v-for="run in ioEarlier" :key="run.id" :run="run" :base="apiBase" />
          </details>
          <p v-if="ioError" class="composer-error" role="alert">{{ t('Capture requests:') }} {{ ioError }}</p>
          </div>
        </div>
        <div v-if="(historyBrowsing || unreadCount) && !viewingPhysicalId" class="timeline-latest-anchor"><HoverInfo :text="t('Return to latest')" v-slot="{ triggerProps }">
          <button v-bind="triggerProps" type="button" class="timeline-latest" :class="{ 'has-unread': unreadCount }" :aria-label="unreadCount ? t('{count} unread · Return to latest', { count: unreadCount }) : t('Return to latest')" @click="returnToLatest">
            <span class="i-lucide-arrow-down" aria-hidden="true" />{{ unreadCount ? t('{count} unread', { count: unreadCount }) : '' }}
          </button>
        </HoverInfo></div>
        <MessageHistoryRail v-if="!mobileLayout" :entries="historyMarkers" :index-at-offset="historyIndexAtOffset" :container="messagesContainer" :reveal="revealHistoryIndex" :active="visible && conversationDocumentVisible && chatRouteActive" @navigate="takeOverReading(); browseHistory()" />
        </div>
      </template>
    </div>
    <template #composer>
      <div ref="composerDock" v-show="composerVisible" class="conversation-dock" :class="{ 'in-flow': !activeSessionId && conversationDocumentVisible, 'mobile-chat': mobileLayout }">
        <div class="session-status-row">
          <SessionWorkStatus v-if="sessionReadable && !isExecution && !viewingPhysicalId"
            :key="`work-status:${activeSessionId}`" :api-base="apiBase" :session-id="activeSessionId" :revision="workRevision"
            :active="paneActive && composerVisible && chatRouteActive" @open="openProjectWork" />
          <SessionWorkControls v-if="sessionReadable && !isCall && !viewingPhysicalId" :key="`work-controls:${activeSessionId}`"
            :api-base="apiBase" :session-id="activeSessionId" :can-write="!isDirectChat || canStartTurn" :active="paneActive && composerVisible && chatRouteActive"
            :subagents="activeSubagents" :stages="displayedSessionStages" @inspect="inspectExecution" />
          <div v-if="isExecution && !viewingPhysicalId" class="chat-working execution-summary" :class="{ 'work-chip-active': composerWorking }" role="status" aria-live="polite">
            <SessionActivity :stage="sessionStage" :hide-symbol="!isWaitingStage(sessionStage)" />
            <span class="chat-working-detail">{{ executionTraceDetail(activeSession, isCall) }}</span>
            <WorkingWave v-if="composerWorking" />
          </div>
          <div v-else-if="(showWorkingStatus || activeSubagents.length) && !viewingPhysicalId" class="chat-working" :class="[sessionStage, { 'has-subagents': activeSubagents.length, 'work-chip-active': composerWorking }]" role="status" aria-live="polite"
            :title="sessionStage === 'tool' ? (streamingToolCallData?.name || t('Running a tool call')) : undefined">
            <SessionActivity v-if="showWorkingStatus" :stage="sessionStage" :hide-symbol="!isWaitingStage(sessionStage)" />
            <template v-if="activeSubagents.length">
              <span class="working-status-divider" v-if="showWorkingStatus" aria-hidden="true">·</span>
              <span class="subagent-status-label">{{ subagentActivityLabel(activeSubagentActivity) }}</span>
              <span class="subagent-status-detail" :title="activeSubagentDetails">{{ activeSubagentDetails }}</span>
            </template>
            <WorkingWave v-if="composerWorking" />
          </div>
        </div>
        <YieldQuestion v-if="!isCall" ref="yieldQuestion" :api-base="apiBase" :session-id="activeSessionId"
          :active="visible && composerVisible && !viewingPhysicalId && chatRouteActive"
          :stage="sessionStage" :can-answer="selectedChatMatches" @cancelled="handleYieldCancelled"
          :use-composer="isDirectChat && !viewingPhysicalId" :composer-id="domId('message-input')" :composer-busy="submittingMessage"
          @request="handleYieldRequest" @confirmed="inlineConfirmation = $event" @inspect="inspectExecution" @custom="focusQuestionComposer" />
        <BotChatSetup :api-base="apiBase" :project-id="projectId || liveProjectId(apiBase)" :session-id="activeSessionId"
          :active="visible && composerVisible && !viewingPhysicalId && chatRouteActive"
          :can-submit="true" />
        <CredentialRequest v-if="isDirectChat && !isExecution" :api-base="apiBase"
          :project-id="projectId || liveProjectId(apiBase)" :session-id="activeSessionId"
          :active="visible && composerVisible && !viewingPhysicalId && chatRouteActive"
          :stage="sessionStage" :can-submit="true" />

        <div v-if="channelConversation && !viewingPhysicalId" class="channel-conversation-settings" :aria-label="t('This conversation')">
          <div class="channel-settings-row">
            <ModelSelector :key="activeSessionId" :settings="reasoningSettings"
              :conversation-defaults="channelConversation" :usage-api-base="apiBase"
              :context-disabled="requestBusy" :busy="savingSettings" @change-settings="changeReasoningSettings" />
            <span class="channel-settings-scope">{{ t(channelConversation ? 'This conversation only · Applies to new turns' : 'This automation conversation · Applies to new turns') }}</span>
          </div>
          <p v-if="savingSettings" class="channel-settings-note" role="status">{{ t('Saving conversation settings...') }}</p>
          <p v-if="channelConversation && !activeSession?.inferenceDefaults" class="composer-error" role="alert">{{ t('Conversation defaults are unavailable. Refresh or check the published Agent configuration.') }}</p>
          <p v-if="settingsError" class="composer-error" role="alert">{{ settingsError }}</p>
          <p v-if="modelSelection?.error.value" class="composer-error" role="alert">{{ modelSelection.error.value }}</p>
        </div>

        <div v-if="memberChat && selectedChatMatches && !viewingPhysicalId" class="chat-composer member-footer">
          <span>{{ t('Member conversation · Read-only') }}</span>
          <button v-if="coordinatorId !== activeSessionId" type="button" class="btn btn-sm" @click="openCoordinator">
            <span class="i-lucide-arrow-up-left" aria-hidden="true" />{{ t('Back to Coordinator') }}
          </button>
          <button v-if="requestBusy && !canReplyToMember" type="button" class="btn btn-sm" :disabled="currentRequest?.state.stopping" @click="stopCurrentRequest">
            <span class="i-lucide-square" aria-hidden="true" />{{ currentRequest?.state.stopping ? t('Stopping current request; waiting for Main...') : t('Stop current request') }}
          </button>
          <p v-if="!canReplyToMember && (currentRequest?.state.error || composerError)" class="composer-error" role="alert">{{ currentRequest?.state.error || composerError }}</p>
        </div>
        <p v-else-if="activeSessionId && isDirectChat && !activeSession && !canStartTurn && !viewingPhysicalId" class="chat-composer member-footer" role="status">
          {{ composerError || sessionsError || (sessionsLoading ? t('Loading conversation…') : t('This conversation or execution is no longer available. Close it and refresh the conversation list.')) }}
        </p>
        <!-- The result reply is a separate first-send path, never a write to the run. -->
        <div v-if="replyState?.lookup === 'failed'" class="composer-error" role="alert">
          {{ t('Could not check the linked conversation.') }}
          <button type="button" class="btn btn-sm" @click="checkDiscussion">{{ t('Retry') }}</button>
        </div>
        <AutomationReply v-if="replies && publishedRun && discussionRun && !discussion && (!replyState || replyState.lookup === 'ready' || !!replyState.draft)"
          ref="replyEditor" :key="JSON.stringify([apiBase, discussionProject, activeSessionId])"
          :replies="replies" :project-id="discussionProject" :run-session-id="activeSessionId" :admitted="replySent" />
        <div v-else-if="canStartTurn || canReplyToMember" class="chat-composer">
          <div v-if="canStartTurn && providerNotice" class="resume-bar provider-failure" :role="providerReadiness?.checking.value ? 'status' : 'alert'">
            <div><strong>{{ t('Model provider is not ready') }}</strong><p>{{ providerNotice }}</p>
              <button v-if="providerReadiness?.canConfigure.value" class="provider-settings-button" @click="router.push({ name: 'settings', params: { section: 'providers' } })">{{ t('Open provider settings') }}</button>
            </div>
            <button class="btn btn-sm" :disabled="providerReadiness?.checking.value" @click="providerReadiness?.retry()">{{ t('Retry') }}</button>
          </div>
          <div v-if="canStartTurn && currentRecovery && !requestBusy" class="resume-bar" :class="{ 'provider-failure': currentRecovery.providerFailure }" :role="currentRecovery.providerFailure ? 'alert' : 'status'">
            <div>
              <strong>{{ currentRecovery.providerFailure ? t('Model provider failed') : currentRecovery.reason === 'stopped' ? t('Request stopped') : currentRecovery.reason === 'failed' ? t('Request failed') : t('Request interrupted') }}</strong>
              <p v-if="currentRecovery.providerFailure">{{ providerFailureMessage(currentRecovery.providerFailure) }}</p>
              <template v-if="currentRecovery.providerFailure">
                <p>{{ t('This request has stopped; no automatic retry is pending. The rules below describe the retry policy, not the attempts made for this request.') }}</p>
                <details class="provider-retry-details">
                  <summary>{{ t('Automatic retry rules and safety limits') }}</summary>
                  <ul><li v-for="rule in providerRetryGuidance()" :key="rule">{{ rule }}</li></ul>
                </details>
              </template>
              <p>{{ t('Continue without adding a message.') }}</p>
              <p v-if="currentRecovery.pendingToolCalls">{{ t('Remote shell calls only check the Child\'s saved execution record; a missing result stays unknown.') }}</p>
              <button v-if="currentRecovery.providerFailure" class="provider-settings-button" @click="router.push({ name: 'settings', params: { section: 'providers' } })">{{ t('Open provider settings') }}</button>
              <label v-if="currentRecovery.pendingToolCalls" class="resume-confirm">
                <input type="checkbox" :checked="acknowledgedRecoveryId === currentRecovery.id"
                  @change="acknowledgeRecovery($event, currentRecovery.id)" />
                {{ t('I understand other unfinished tools may run again and repeat side effects.') }}
              </label>
            </div>
            <button class="resume-button" :aria-label="t('Resume interrupted request')"
              :disabled="!!desktop || !!providerNotice || savingSettings || pickingContext || !!currentRecovery.pendingToolCalls && acknowledgedRecoveryId !== currentRecovery.id"
              @click="resumeCurrentRequest()">
              <span class="i-lucide-play w-4 h-4" aria-hidden="true" /> {{ t('Continue') }}
            </button>
          </div>
          <div v-if="canResend" class="resend-bar">
            <button class="resend-btn" :disabled="!!providerNotice" @click="resendLastMessage()"><span class="i-lucide-rotate-ccw w-3.5 h-3.5" aria-hidden="true" /> {{ t('Resend last message') }}</button>
          </div>
          <div ref="composerBox" class="composer-box" :class="{ 'attachment-drop-target': attachmentDropTarget, 'composer-dual-actions': requestBusy && showComposerSend, 'composer-answering': answeringQuestion }"
            @dragover="handleAttachmentDragOver" @dragleave="handleAttachmentDragLeave" @drop="handleAttachmentDrop">
          <p v-if="answeringQuestion" :id="domId('reply-context')" class="composer-reply-context">
            <span class="i-lucide-message-circle-reply w-4 h-4" aria-hidden="true" />
            <span>{{ inlineAsk && inlineTarget < 0 ? t('Review your answers above.')
              : inlineAsk && inlineAsk.questions.length > 1 ? t('Answering question {number} of {total}', { number: inlineTarget + 1, total: inlineAsk.questions.length }) : t('Your answer') }}</span>
          </p>
          <SlashCommandMenu ref="slashMenu" :api-base="apiBase" :session-id="activeSessionId || ''"
            :text="inputText" :input="chatInput" :focused="composerFocused"
            :selection-start="composerSelection.start" :selection-end="composerSelection.end"
            :active="!desktop && paneActive && keyboardActive && composerVisible && !viewingPhysicalId && !answeringQuestion && !submissionBusy && !composerComposing && chatRouteActive"
            @complete="completeSlashCommand" />
          <SessionReferenceMenu ref="sessionReferenceMenu" :api-base="apiBase" :stages="displayedSessionStages" :project-id="projectId || liveProjectId(apiBase)" :sessions="allSessions" :session-id="activeSessionId || ''"
            :text="inputText" :input="chatInput" :focused="composerFocused"
            :selection-start="composerSelection.start" :selection-end="composerSelection.end"
            :active="!desktop && paneActive && keyboardActive && composerVisible && !viewingPhysicalId && !answeringQuestion && !submissionBusy && !composerComposing && chatRouteActive"
            @complete="completeSessionReference" />
          <input ref="attachmentInput" class="composer-file-input" type="file" :accept="remoteConversation ? remoteChatAccept : undefined" multiple @change="handleAttachmentInput" @cancel="closeAttachmentPicker">
          <div v-if="uploadProgress" class="attachment-transfer">
            <span role="status">{{ t('Uploaded {done} of {total}', uploadProgress) }}</span>
            <button type="button" @click="cancelUpload">{{ t('Cancel upload') }}</button>
          </div>
          <div v-else-if="canStartTurn && uploadRetry && !submissionBusy" class="attachment-transfer">
            <button type="button" :disabled="!canSend" @click="uploadRetry.run()">{{ uploadRetry.queue ? t('Retry upload and queue') : t('Retry upload and send') }}</button>
          </div>
          <ComposerAttachments v-model:quality="photoQuality" :attachments="pendingAttachments" :busy="submissionBusy" allow-insert
            @preview="openImagePreview" @insert="insertImageReference" @remove="removePendingAttachment" />
          <div v-if="!inlineAsk && selectedWorkflowReference" class="composer-context" role="status" :aria-label="t('Current selection')">
            <span class="context-chip">
              <span class="context-icon i-lucide-workflow" aria-hidden="true" />
              <span>{{ t('Current selection') }}: {{ selectedWorkflowReference.label }}</span>
              <HoverInfo :text="t('Clear selection')" v-slot="{ triggerProps }">
                <button v-bind="triggerProps" :aria-label="t('Clear selection')" type="button" @click="clearWorkflowReference"><span class="i-lucide-x w-3.5 h-3.5" aria-hidden="true" /></button>
              </HoverInfo>
            </span>
          </div>
          <div v-if="!inlineAsk && gltfReferences.length" class="composer-context gltf-reference-context" :aria-label="t('Attached context')">
            <span v-for="item in gltfChips" :key="item.key" class="context-chip">
              <span class="context-icon i-lucide-box" aria-hidden="true" />
              <HoverInfo :text="item.details" v-slot="{ triggerProps }">
                <span v-bind="triggerProps" tabindex="0" class="gltf-reference-label">{{ item.label }}</span>
              </HoverInfo>
              <HoverInfo :text="t('Remove {name}', { name: item.label })" v-slot="{ triggerProps }">
                <button v-bind="triggerProps" type="button" :disabled="submissionBusy" :aria-label="t('Remove {name}', { name: item.label })" @click="gltfReferenceDraft.remove(composerKey, new Set([item.key]))"><span class="i-lucide-x w-3.5 h-3.5" aria-hidden="true" /></button>
              </HoverInfo>
            </span>
          </div>
          <div v-if="!inlineAsk && otioReferences.length" class="composer-context" :aria-label="t('Attached context')">
            <span v-for="item in otioReferences" :key="item.key" class="context-chip otio-reference-chip">
              <button v-if="item.attachment?.previewUrl" type="button" class="attachment-preview" aria-haspopup="dialog" :aria-label="t('View image: {name}', { name: item.attachment.file.name })"
                @click="openImagePreview({ src: item.attachment.previewUrl, name: item.attachment.file.name, trigger: $event.currentTarget as HTMLButtonElement })">
                <img :src="item.attachment.previewUrl" class="attachment-thumb" alt="">
              </button>
              <span v-else class="context-icon i-lucide-film" aria-hidden="true" />
              <span>{{ item.label }}</span>
              <HoverInfo :text="t('Remove {name}', { name: item.label })" v-slot="{ triggerProps }">
                <button v-bind="triggerProps" type="button" :disabled="submissionBusy" :aria-label="t('Remove {name}', { name: item.label })" @click="otioReferenceDraft.remove(composerKey, new Set([item.key]))"><span class="i-lucide-x w-3.5 h-3.5" aria-hidden="true" /></button>
              </HoverInfo>
            </span>
          </div>
          <div v-if="!inlineAsk && manuallyAttachedReferences.length" class="composer-context" :aria-label="t('Attached context')">
            <span v-for="item in manuallyAttachedReferences" :key="inputReferenceKey(item.reference)" class="context-chip">
              <span class="context-icon i-lucide-workflow" aria-hidden="true" />
              <span>{{ item.label }}</span>
              <HoverInfo :text="t('Remove {name}', { name: item.label })" v-slot="{ triggerProps }">
                <button v-bind="triggerProps" :disabled="submissionBusy" :aria-label="t('Remove {name}', { name: item.label })" @click="removeInputReference(inputReferenceKey(item.reference))"><span class="i-lucide-x w-3.5 h-3.5" aria-hidden="true" /></button>
              </HoverInfo>
            </span>
          </div>
          <div v-if="!inlineAsk && contextItems.length" class="composer-context" :aria-label="t('Attached context')">
            <span v-for="(item, index) in contextItems" :key="`${item.kind}:${item.path}`" class="context-chip" :title="item.path">
              <span class="context-icon" :class="item.kind === 'folder' ? 'i-lucide-folder' : 'i-lucide-file'" aria-hidden="true" />
              <span>{{ chatContextName(item.path) }}</span>
              <button :disabled="submissionBusy" :aria-label="t('Remove {value1}', { value1: chatContextName(item.path) })" @click="contextItems.splice(index, 1)"><span class="i-lucide-x w-3.5 h-3.5" aria-hidden="true" /></button>
            </span>
          </div>
          <div v-if="desktop || desktopTarget" class="desktop-mode" :class="{ enabled: desktop }">
            <button v-if="!desktop" type="button" class="btn btn-sm desktop-toggle" :aria-expanded="desktopPreview"
              :disabled="requestBusy || submissionBusy || manualAnswerOnly || !!currentRecovery" @click="desktopPreview = !desktopPreview">
              <span class="i-lucide-monitor w-4 h-4" aria-hidden="true" />{{ t('Desktop control') }} · {{ desktopTarget?.label }}
            </button>
            <template v-else>
              <span role="status">{{ desktopValid ? t('Desktop control on') : t('Desktop target changed. Turn off and select again.') }} · {{ desktop.label }}</span>
              <button type="button" class="btn btn-sm desktop-off" @click="disableDesktop">{{ t('Turn off') }}</button>
              <span v-if="manualAnswerOnly">{{ t('Answer manually. Voice control is paused.') }}</span>
            </template>
            <template v-if="desktopPreview && desktopTarget">
              <span>{{ t('The current model will receive screenshots and window controls and can operate this desktop. Select a vision model such as deepseek-flash.') }}</span>
              <button type="button" class="btn btn-sm desktop-enable" :disabled="requestBusy || submissionBusy || manualAnswerOnly || !!currentRecovery" @click="enableDesktop">{{ t('Enable for this chat') }}</button>
            </template>
          </div>
          <ComposerEffort v-if="canStartTurn" ref="effort" :key="inlineDraftKey" :model="conversationModel" :settings="reasoningSettings"
            :inherited="inheritedReasoning" :disabled="inferenceLocked || savingSettings"
            :apply="changeReasoningSettings" />
          <MessageComposer
            ref="composer"
            :editor-key="inlineDraftKey"
            :images="composerImages"
            @preview="previewComposerImage"
            :id="domId('message-input')"
            v-model="inputText"
            :placeholder="answeringQuestion ? t('Type your answer...') : desktop ? t('Describe a desktop action in plain text…') : mobileLayout ? t('Message...') : remoteConversation ? t('Ask anything about this remote workspace...') : t('Ask anything, or add files and folders for context...')"
            :aria-label="answeringQuestion ? t('Your answer to the pending question') : t('Message')"
            :aria-describedby="answeringQuestion ? domId('reply-context') : undefined"
            :aria-expanded="!!(sessionReferenceMenu?.open || slashMenu?.open)"
            :aria-controls="sessionReferenceMenu?.open ? sessionReferenceMenu.listId : slashMenu?.open ? slashMenu.listId : undefined"
            :aria-activedescendant="sessionReferenceMenu?.activeId || slashMenu?.activeId"
            :disabled="submissionBusy || !!inlineAsk && inlineTarget < 0"
            @keydown="handleKeyDown"
            @input="updateComposerSelection()"
            @focus="composerFocused = true; updateComposerSelection()"
            @blur="composerFocused = false"
            @click="updateComposerSelection(); openConversationLink($event)"
            @keyup="updateComposerSelection"
            @select="updateComposerSelection"
            @compositionstart="composerComposing = true"
            @compositionend="composerComposing = false; updateComposerSelection()"
            @paste.capture="handleComposerPaste"
            @wheel="effort?.wheel($event)"
            :feedback-target="composerBox" :navigation="route.fullPath" :session-id="activeSessionId || undefined"
            :visible="visible && composerVisible && chatRouteActive" :keyboard-active="keyboardActive && paneActive && !viewingPhysicalId"
            :realtime-allowed="realtimeAllowed" @realtime-text="sendRealtimeText"
            :desktop-key="desktop?.key" :desktop-turn="desktopTurn" @desktop-stop="stopDesktop"
            :audio-base="canStartTurn ? apiBase : undefined" :draft-key="composerKey" :draft-revision="audioDraftRevision" @auto-send="sendTranscript"
            :audio-disabled="!canStartTurn || manualAnswerOnly || (desktop ? !desktopValid : !!remoteConversation || !!draftRemote) || !!viewingPhysicalId || isExecution"
            :hint="currentRequest?.state.stopping ? t('Stopping current request; waiting for Main...') : preparingSend ? t('Starting conversation...') : submittingMessage ? t('Sending...') : pastingFiles ? t('Reading copied files...') : desktop && !answeringQuestion ? t('Plain text only · Esc to stop') : queueModifier && !inlineAsk ? t('Ctrl+Enter to add to queue') : answeringQuestion ? t('Enter to answer · Shift+Enter for a new line') : imageEditsBusy.size ? t('Preparing marked image...') : attachmentDropTarget ? t('Drop files to attach') : savingSettings ? t('Saving conversation settings...') : pickingContext ? t('Choosing context...') : sessionStage === 'rate-limit' ? t('Waiting for model rate limit (automatic retry)') : requestBusy ? t('Enter for guidance · Ctrl+Enter to queue') : t('Enter to send · Ctrl+Enter to queue')">
            <template #controls>
              <button v-if="canReplyToMember && canAttachFiles" type="button" class="btn btn-sm" :disabled="submissionBusy" @click="openAttachmentPicker()">{{ t('Add file') }}</button>
              <ComposerPopover v-if="canStartTurn && !desktop" ref="composerOptions" :label="mobileLayout ? t('Message options') : t('Add attachments or context')" :sheet="mobileLayout" :title="composerPopoverTitle" :disabled="mobileLayout ? pickingContext || submissionBusy : !canOpenComposerPopover || pickingContext || submissionBusy" :width="220">
                <template #trigger><span class="i-lucide-plus w-5 h-5" aria-hidden="true" /></template>
                <template #default="{ close, open }">
                  <ComposerMedia v-if="mobileLayout && open && visible && composerVisible && chatRouteActive && canAttachFiles && !submissionBusy" :key="inlineDraftKey"
                    @pick="close(); openAttachmentPicker($event)" @attach="close(); attachPickedFiles([$event])" />
                  <button type="button" class="context-action" :disabled="!canOpenComposerPopover" @click="close(); canPickContext ? pickContext('file') : openAttachmentPicker()">
                    <span class="context-icon i-lucide-file-plus" aria-hidden="true" />
                    {{ t('Add file') }}
                  </button>
                  <button class="context-action" :disabled="!canPickContext" @click="close(); pickContext('folder')">
                    <span class="context-icon i-lucide-folder-plus" aria-hidden="true" />
                    {{ t('Add folder') }}
                  </button>
                  <button v-if="canPickContext" type="button" class="context-action" @click="close(); openAttachmentPicker()">
                    <span class="context-icon i-lucide-image-plus" aria-hidden="true" />
                    {{ t('Upload image / file') }}
                  </button>
                  <div v-if="mobileLayout" class="mobile-message-settings">
                    <ModelSelector :settings="reasoningSettings" :context-disabled="requestBusy" :busy="savingSettings" :usage-api-base="apiBase" @change-settings="changeReasoningSettings" />
                    <button v-if="requestBusy && !answeringQuestion" class="context-action" :disabled="!canSend" @click="close(); sendMessage()">{{ t('Send guidance to running agent') }}</button>
                  </div>
                </template>
              </ComposerPopover>
              <ModelSelector v-if="canStartTurn && (!mobileLayout || desktop)" :settings="reasoningSettings" :context-disabled="requestBusy" :busy="savingSettings" :usage-api-base="apiBase" @change-settings="changeReasoningSettings" />
            </template>
            <template #stop>
              <button
                v-if="requestBusy"
                class="composer-send composer-stop"
                :disabled="currentRequest?.state.stopping"
                :aria-busy="currentRequest?.state.stopping || undefined"
                :aria-label="t('Stop current request')"
                :title="currentRequest?.state.stopping ? t('Stopping current request; waiting for Main...') : t('Stop current request; queued messages are kept')"
                @click="stopCurrentRequest()"
              >
                <span class="i-lucide-square w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </template>
            <template #send>
              <button
                v-if="showComposerSend && (!inlineAsk || inlineTarget >= 0)"
                class="composer-send"
                :class="{ 'composer-queue': queueModifier && !inlineAsk }"
                :disabled="!canSend"
                :aria-label="queueModifier && !inlineAsk ? t('Add to queue') : answeringQuestion ? t('Send answer') : t('Send message')"
                :title="desktop && !answeringQuestion ? undefined : submissionBusy ? t('Sending...') : queueModifier && !inlineAsk ? t('Add to queue (Ctrl+Enter)') : answeringQuestion ? t('Send answer (Enter)') : t('Send message (Enter); Ctrl+Enter to add to queue; Shift+Enter for a new line')"
                @click="sendMessage(undefined, { queue: queueModifier || $event.ctrlKey })"
              >
                <span :class="queueModifier && !inlineAsk ? 'i-lucide-list-plus' : answeringQuestion ? 'i-lucide-message-circle-reply' : 'i-lucide-arrow-up'" class="w-5 h-5" aria-hidden="true" />
              </button>
            </template>
          </MessageComposer>
          </div>
          <p v-if="mobileLayout && (preparingSend || submittingMessage || imageEditsBusy.size || savingSettings || pickingContext)"
            class="mobile-composer-note" role="status">{{ preparingSend ? t('Starting conversation...') : submittingMessage ? t('Sending...') : imageEditsBusy.size ? t('Preparing image...') : savingSettings ? t('Saving settings...') : t('Choosing context...') }}</p>
          <p v-if="composerError" class="composer-error" role="alert">{{ composerError }}</p>
          <p v-if="currentRequest?.state.error" class="composer-error" role="alert">{{ currentRequest.state.error }}</p>
          <p v-if="stageError && requestBusy" class="composer-error" role="status">{{ stageError }}</p>
          <p v-if="settingsError" class="composer-error" role="alert">{{ settingsError }}</p>
          <p v-if="composerDraft.error.value" class="composer-error" role="alert">{{ composerDraft.error.value }}</p>
        </div>
      </div>
    </template>
    </FileWorkbench>
    <SelectionMenu ref="selectionMenu" :container="messagesContainer"
      :active="visible && keyboardActive && conversationDocumentVisible && chatRouteActive"
      :can-quote="canQuoteSelection" @quote="quoteSelection" />
    <SessionDeleteDialog v-if="deletion" :target="deletion" @close="deletion = undefined" @deleted="sessionsDeleted" />
    <ImageViewer v-if="imagePreview" :image="imagePreview" :context-key="attachmentContextKey"
      :editable="canQuoteSelection && canAttachFiles && !submissionBusy"
      @image-context="handleDraftImageContext" @image-busy="handleImageBusy" @close="imagePreview = undefined" />
  </div>
</template>

<script setup lang="ts">
import { conversationStartKey, type ConversationStartState, type ConversationStartData } from '../conversation-start-context.ts'
import { parseSessionDetails } from '../session-details.ts'
import { teamAssignment, memberReport, memberReportLabel } from '../team-history.ts'
import { parseWorkView } from '../work-alignment.ts'
import GenerationPreview from './GenerationPreview.vue'
import { createGenerationFeed } from '../generation-feed.ts'
import { createInitialLiveSnapshot } from '../initial-live-snapshot'
import { canUseConversationHistory, createConversationSnapshotRefresh, preferPinnedReadonlyHistory } from '../conversation-snapshot-refresh.ts'
import { createMarkdown } from '../markdown.ts'
import { t, formatNumber } from '../i18n.ts'
import { formatUsageCost, validCostUsage, type CostUsage } from '../usage-cost.ts'
import { imageFailureLabel, mergeInputDelivery } from '../chat-input-delivery.ts'
import { createSendNow, waitingInput } from '../chat-send-now.ts'
import { isChatInputDelivery, webInputRequestId, type ChatInputDelivery } from '../../../src/shared/chat-input-delivery.ts'
import { attentionHistory, attentionSubmission } from '../attention-feedback.ts'
import { ref, shallowRef, shallowReactive, reactive, markRaw, computed, inject, provide, nextTick, onActivated, onDeactivated, onMounted, onUpdated, onUnmounted, useId, watch } from 'vue'
import { Virtualizer } from 'virtua/vue'
import { HistoryRow, historyPageLead, historyPresentationRows, historyRevealRow, useProgressiveHistory } from '../progressive-history'
import { HISTORY_PREPEND_PAGE_SIZE } from '../../../src/shared/history-wire.ts'
import { createCommitBottomScroll, firstSessionIndex, withCallActivity } from '../chat-render-hotspots'
import { useRoute, useRouter } from 'vue-router'
import { useProviderReadiness, providerReadinessMessage, providerBlocksSubmission } from '../provider-readiness.ts'
import { providerFailureMessage, providerRetryGuidance } from '../provider-setup.ts'
import DOMPurify from 'dompurify'
import SessionReferenceMenu from './SessionReferenceMenu.vue'
import { useMobileResources } from '../mobile-resources.ts'
import { mobileSessionKey } from '../mobile-client.ts'
const mobileResources = useMobileResources()
const mobileSession = inject(mobileSessionKey, undefined)
let finishAttachmentPicker: (() => void) | undefined
function closeAttachmentPicker() { finishAttachmentPicker?.(); finishAttachmentPicker = undefined }
onUnmounted(closeAttachmentPicker)
import { exitAnswerHtml, sanitizeAnswerHtmlRoots } from '../answer-html'
import MarkdownContent from './MarkdownContent.vue'
import MessageCopyActions from './MessageCopyActions.vue'
import { exitStrongCompatibility } from '../markdown-strong-compat.ts'
import MessageAttachments from './MessageAttachments.vue'
import ImageViewer from './ImageViewer.vue'
import { imagePreviewFromEvent, imagePreviewMarkup, type ImagePreview } from '../image-viewer.ts'
import { messageAttachments } from '../message-attachments.ts'
import { historyImageScopeKey, isHistoryImage } from '../history-image.ts'
import type { PhotoQuality } from '../chat-photo.ts'
import {
  activeFollowUpOptions,
  followUpOptions,
  hasFollowUpOptionDrag,
  insertFollowUpOptionText,
  readFollowUpOptionDrag,
  startFollowUpOptionDrag,
} from '../followup-options.ts'
import { conversationFileLink } from '../conversation-file-link.ts'
import { discordReviewLink } from '../discord-integration.ts'
import { mobileOfflineKey } from '../mobile-offline.ts'
import { mobileDirectoryKey, mobileLines, mobileScratchKey, useMobileDraft } from '../mobile-chat-binding.ts'
import { composerDraftKey, useComposerDraft } from '../composables/useComposerDraft.ts'
import { useInputReferenceDraft } from '../composables/useInputReferenceDraft.ts'
import { WorkflowInputReferencesKey, captureInputReferences, inputReferenceKey, type LabeledInputReference, type AttachReferenceResult } from '../workflow-input-references.ts'
import { useDiagnosisNavigation } from '../composables/useDiagnosisNavigation.ts'
import DiagnosisDialog from './DiagnosisDialog.vue'
import SessionDiagnosis from './SessionDiagnosis.vue'
import SessionDeleteDialog from './SessionDeleteDialog.vue'
import type { SessionDeletionTarget } from '../session-deletion.ts'
import ModelSelector from './ModelSelector.vue'
import ComposerPopover from './ComposerPopover.vue'
import DraftHeading from './DraftHeading.vue'
import ComposerAttachments from './ComposerAttachments.vue'
import ComposerMedia from './ComposerMedia.vue'
import { configurePicker, type MediaPicker } from '../composer-media.ts'
import MessageComposer from './MessageComposer.vue'
import ComposerEffort from './ComposerEffort.vue'
import type { ComposerInput } from '../composer-references.ts'
import SlashCommandMenu from './SlashCommandMenu.vue'
import MessageHistoryRail from './MessageHistoryRail.vue'
import FileWorkbench from './files/FileWorkbench.vue'
import { EditorGroupsKey, EditorOwnerKey } from '../editor-groups.ts'
import type { KnowledgeTabRequest, ProjectTab } from '../file-workbench.ts'
import { createHomeTreeCache, HomeTreeCacheKey } from '../home-tree-cache.ts'
import SelectionMenu from './SelectionMenu.vue'
import { insertQuote } from '../selection-actions.ts'
import MessageTimestamp from './MessageTimestamp.vue'
import SessionActivity from './SessionActivity.vue'
import SegmentNavigation from './SegmentNavigation.vue'
import HoverInfo from './HoverInfo.vue'
import ConversationHistoryMenu from './ConversationHistoryMenu.vue'
import WorkingWave from './WorkingWave.vue'
import YieldQuestion from './YieldQuestion.vue'
import InputQuestion from './InputQuestion.vue'
import InlineAskRound from './InlineAskRound.vue'
import { inlineAskRounds, type InlineAskRound as AskRound, type InlineAskConfirmation } from '../inline-ask-history.ts'
import { isInlineAskRequest, inlineAnswerTarget, validateInlineAnswers, type InlineAskAnswer, type InlineAskRequest } from '../inline-ask.ts'
import { inlineInputQuestions } from '../input-history.ts'
import { composerSubmitIntent } from '../composer-submit.ts'
import SessionWorkControls from './SessionWorkControls.vue'
import SessionWorkStatus from './SessionWorkStatus.vue'

import SessionMessageDisclosure from './SessionMessageDisclosure.vue'
import { isInputRequest, MAX_YIELD_CUSTOM_TEXT_LENGTH, yieldDeadlineText, type AskRequest } from '../yield-requests.ts'
import { MAX_ANSWER_ATTACHMENTS } from '../../../src/sessions/answer-media.ts'
import CredentialRequest from './CredentialRequest.vue'
import BotChatSetup from './BotChatSetup.vue'
import ChannelInboxNotice from './ChannelInboxNotice.vue'
import ChannelGroupContext from './ChannelGroupContext.vue'
import { serviceGroupKey } from '../service-groups.ts'
import ExecutionMessage from './ExecutionMessage.vue'
import ConversationSkeleton from './ConversationSkeleton.vue'
import MessageAction from './MessageAction.vue'
import { inlineMessageActions } from '../message-actions.ts'
import ConversationEvent from './ConversationEvent.vue'
import { parseResponseContext, type ResponseContext } from '../../../src/sessions/response-context-contract.ts'
import { inlineExecutionMessages } from '../execution-messages.ts'
import { isLegacyVideoEvent, isQQDeliveryEvent, isSessionLocalSnapshot } from '../../../src/sessions/runtime-context-contract.ts'
import { parseChatEvent, parseLiveSessionMessage, eventSourceSession, type ChatEventMeta } from '../chat-events.ts'
import { activeSubagentsByOwner, executionStages, executionTraceDetail, isOneShot, ownedExecutions, subagentActivityLabel, summarizeSubagents } from '../subagent-executions.ts'
import FoldersSidebar from './FoldersSidebar.vue'
import { apiUrl, hostBase } from '../api-url.ts'
import { gltfCaptureChatHeaders } from '../gltf-capture-bridge.ts'
import { composeGltfReferenceMessage, createGltfReferenceDraftBridge, GltfReferenceDraftKey, gltfReferenceChips, prepareGltfDraftCapture, registerGltfReferenceDraft, useGltfReferenceDraft } from '../gltf-reference.ts'
import { composeOtioReferenceMessage, createOtioDraftBridge, OtioDraftKey, registerOtioDraft, useOtioReferenceDraft, type OtioDraftReference } from '../otio-draft.ts'
import { createUuid } from '../uuid.ts'
import { automationChatLocation } from '../automations.ts'
import { useAutomationConversation } from '../composables/useAutomationConversation.ts'
import AutomationConversationInfo from './AutomationConversationInfo.vue'
import AutomationResultMessage from './AutomationResultMessage.vue'
import AutomationReply from './AutomationReply.vue'
import AutomationDiscussionLink from './AutomationDiscussionLink.vue'
import { AutomationRepliesKey, useDiscussionNavigation, type ResultDiscussion } from '../automation-reply.ts'
import { automationResult } from '../automation-result.ts'
import { provideModelSelection, useModelSelection } from '../model-selection.ts'
import { isRecord, type SidebarSession } from '../folders-sidebar.ts'
import { markReplyRead, unreadAutomationResult, unreadReplies, vReplyRead } from '../reply-reads.ts'
import { liveProjectId, useLiveClientPool } from '../composables/useLiveClient.ts'
import { timelineCanPrepend, retainTimelineRollover, timelineBoundaryPositions, reconcileTimelineKeys, mergeLiveHistoryAppend, limitFollowingTimeline, type TimelineSegment } from '../conversation-timeline.ts'
import { useChatResourceStore } from '../stores/chat.ts'
import { requireResourcePinia } from '../stores/app.ts'
import type { LiveSubscription } from '../live-client.ts'
import { useProjectLiveState } from '../composables/useProjectLiveState.ts'
import type { ProjectLiveLease } from '../project-live-state.ts'
import { createFoldersClient, type FolderRecord } from '../folders-client.ts'
import { addChatContext, chatContextName, composeChatMessage, type ChatContextItem } from '../chat-draft.ts'
import ExecutionLocationSelector from './ExecutionLocationSelector.vue'
import { createFolderChatDraft, createRemoteChatDraft } from '../remote-conversations.ts'
import { createExecutionLocationDraft, type ExecutionLocation } from '../execution-locations.ts'
import AutomationPayload from './AutomationPayload.vue'
import { dedicatedRunTitle, isDedicatedRun } from '../conversation-title.ts'
import type { SessionDetails } from '../session-details.ts'
import { imageAttachmentReference, insertAttachmentReference, isImageAttachment, namePastedChatImages, longPastedTextFile, assertRemoteChatMedia, remoteChatAccept, isRemoteChatMedia, isAudioVideoAttachment, appendChatAttachments, canSendChatMessage, clipboardChatFiles, nativeClipboardChatFiles, droppedChatFiles, composeImageReferenceMessage, revokeChatAttachmentPreviews, replaceDraftImageAttachment, updateImageAttachment, uploadChatAttachments, type PendingChatAttachment } from '../chat-attachments.ts'
import { hasFileReference, readFileReference } from '../file-reference-drag.ts'
import { hasImageReference, readImageReference, type ImageContextBusy, type ImageContextUpdate } from '../image-context.ts'
import { useInstallationContext } from '../composables/useInstallationContext.ts'
import { isUserMessage, resendableUserMessage, messageHistoryMarkers } from '../message-history.ts'
import CommandResult from './CommandResult.vue'
import { mergeCommandResults } from '../command-results.ts'
import { isCommandReceipt, type CommandReceipt } from '../../../src/slash-commands/receipt.ts'
import { conversationIconStage, displayedSessionStages as resolveDisplayedStages, isAnimatingStage, isWaitingStage, isWorkingStage, isSettledRequestActivity, shouldRefreshReadonlyHistory, type ConversationActivity, type SessionStage, type WorkingStage } from '../session-activity.ts'
import type { SessionRecovery } from '../../../src/sessions/recovery-contract.ts'
import { canRedirectComposerKey, isComposerFocusKey } from '../composer-autofocus.ts'
import { groupSenderNames, parseSessionMessage, sessionMessageTitle, sessionMessageSourceLabel, type SessionMessageSource } from '../message-author.ts'
import SessionHeading from './SessionHeading.vue'
import IoRequestCard from './io/IoRequestCard.vue'
import { useIoConversation } from '../io/conversation.ts'
import { currentEffort, effortOptionsForModel, isChannelConversation, updateSessionSettings, type ReasoningSettings, type ConversationSettings } from '../session-settings.ts'
import { canReplaceIdleConversation } from '../sidebar-conversation-tabs.ts'
import { draftSettingsKey as createDraftSettingsKey, loadDraftSettings, saveDraftSettings } from '../draft-settings.ts'
import { useConversationNavigation } from '../composables/useConversationNavigation.ts'
import ToolActivityGroup, { type ToolDisclosure } from './ToolActivityGroup.vue'
import ReasoningItem from './ReasoningItem.vue'
import ConversationSummary from './ConversationSummary.vue'
import { backgroundProcess, groupToolActivity } from '../tool-activity.ts'
import { toolImages } from '../tool-images.ts'
import { buildMediaUrl } from '../media-url.ts'
import { createChatRequestControl, resumeChatRequest, type ChatRequestControl } from '../chat-request-control.ts'
import { contentReference, workflowContentReference } from '../content-references.ts'
import { workflowReferenceDisplay } from '../workflow-reference-display.ts'
import { conversationLinkSession, conversationMicroAppLink, isDirectConversation } from '../project-coordination.ts'
import { useMobileChrome } from '../composables/useMobileChrome.ts'
import ConversationSearch from './ConversationSearch.vue'
import QuickActionsOverlay from './QuickActionsOverlay.vue'
import { actionRunning, createQuickActionsClient } from '../quick-actions.ts'
import { isCompactionSummary } from '../message-author.ts'
import { isSearchHistoryMessage, type RawMessage, loadConversationSearchHistory, searchRange, searchTextBlocks, setConversationHighlights, textMatches, type ConversationSearchEntry, type ConversationSearchMatch } from '../conversation-search.ts'

const route = useRoute()
const mobile = useMobileChrome()
const mobileLayout = computed(() => !!mobile?.enabled.value)
const sessionHeading = ref<InstanceType<typeof SessionHeading>>()
async function showMobileSessionDetails() { await nextTick(); await sessionHeading.value?.showDetails() }
async function renameMobileSession() { await nextTick(); await sessionHeading.value?.startRename() }
const router = useRouter()

function openConversationLink(event: MouseEvent) {
  if (event.defaultPrevented) return
  const image = imagePreviewFromEvent(event)
  if (image) { event.preventDefault(); openImagePreview(image); return }
  if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
  const anchor = event.target instanceof Element ? event.target.closest('a') : null
  const reference = anchor && !anchor.hasAttribute('download') && contentReference(anchor.getAttribute('href') ?? '')
  if (reference && reference.kind === 'work') { event.preventDefault(); void router.push(reference.href); return }
  const workflow = anchor && !anchor.hasAttribute('download') && workflowContentReference(anchor.getAttribute('href') ?? '')
  if (workflow) { event.preventDefault(); void router.push(workflow); return }
  const app = anchor && !anchor.hasAttribute('download') &&
    conversationMicroAppLink(anchor.getAttribute('href') ?? '', props.projectId || liveProjectId(props.apiBase))
  if (app) { event.preventDefault(); void router.push(app); return }
  const review = anchor && !anchor.hasAttribute('download') &&
    discordReviewLink(anchor.getAttribute('href') ?? '', props.projectId || liveProjectId(props.apiBase))
  if (review) { event.preventDefault(); void router.push(review); return }
  const id = anchor && conversationLinkSession(anchor.getAttribute('href') ?? '', props.projectId || liveProjectId(props.apiBase))
  if (!id) {
    const file = anchor && !anchor.hasAttribute('download') && conversationFileLink(anchor.getAttribute('href') ?? '')
    if (file && activeSessionId.value && workbench.value) {
      event.preventDefault()
      workbench.value.openLinkedFile(file)
    }
    return
  }
  event.preventDefault()
  if (props.embedded) void router.push({ name: 'chat', params: { projectId: props.projectId, sessionId: id } })
  else requestSession(id)
}

const marked = createMarkdown().use(exitStrongCompatibility).use(exitAnswerHtml)
const defaultLinkOpen = marked.renderer.rules.link_open
marked.renderer.rules.link_open = (tokens, index, options, env, renderer) => {
  tokens[index]!.attrSet('target', '_blank')
  tokens[index]!.attrSet('rel', 'noopener noreferrer')
  return defaultLinkOpen ? defaultLinkOpen(tokens, index, options, env, renderer) : renderer.renderToken(tokens, index, options)
}

// Allow KaTeX/MathML tags and attributes through DOMPurify
const KATEX_TAGS = [
  'math', 'semantics', 'annotation', 'mrow', 'mi', 'mo', 'mn', 'ms', 'mtext',
  'msup', 'msub', 'msubsup', 'mfrac', 'mover', 'munder', 'munderover',
  'mtable', 'mtr', 'mtd', 'msqrt', 'mroot', 'mspace', 'mpadded', 'menclose',
  'mstyle', 'mglyph', 'mmultiscripts', 'mprescripts', 'none',
]
const KATEX_ATTRS = ['mathvariant', 'encoding', 'xmlns', 'display', 'stretchy', 'fence', 'separator', 'lspace', 'rspace', 'accent', 'accentunder', 'columnalign', 'columnlines', 'columnspacing', 'rowlines', 'rowspacing', 'frame', 'framespacing', 'rowalign', 'columnwidth', 'width', 'height', 'depth', 'voffset', 'linethickness', 'scriptlevel', 'minsize', 'maxsize', 'movablelimits', 'notation', 'aria-hidden']

const props = withDefaults(defineProps<{
  apiBase: string
  projectId?: string
  projectName?: string
  managed?: boolean
  selectedOwner?: boolean
  takeOtioReference?: () => OtioDraftReference | undefined
  initialFolder?: FolderRecord
  openRemote?: boolean
  draftRevision?: number
  inspection?: boolean
  embedded?: boolean
  sessionId?: string
  childSessionId?: string
  enableChildPane?: boolean
  keyboardActive?: boolean
  visible?: boolean
  knowledgeRequest?: KnowledgeTabRequest
  automationRun?: boolean
}>(), { selectedOwner: true, embedded: false, enableChildPane: false, keyboardActive: true, visible: true })
const activated = ref(true)
const editorGroups = inject(EditorGroupsKey, undefined)
const editorOwner = inject(EditorOwnerKey, '')
const conversationFocused = computed(() => editorGroups ? editorGroups.focused(`${editorOwner}:`) : props.keyboardActive)
const chatRouteActive = computed(() => !!editorGroups || !!props.inspection || route.name === 'chat')
const paneActive = computed(() => props.visible && activated.value)
const livePool = useLiveClientPool()
const chatResources = useChatResourceStore(requireResourcePinia()).owner
const chatReadScope = () => ({ projectId: props.projectId ?? liveProjectId(props.apiBase) })
const projectLiveState = useProjectLiveState()
let projectLease: ProjectLiveLease | undefined
onActivated(() => { activated.value = true })
onDeactivated(() => { activated.value = false })
const emit = defineEmits<{
  'open-child': [target: { primaryId: string; childId: string }]
  'close-child': []
  'primary-change': [id: string]
  'child-navigation': [id: string]
  closed: []
  deleted: [id: string]
  navigate: [id: string]
  prepared: [id: string]
  'knowledge-navigation': [active: boolean, entryId?: string]
  'project-navigation': [tab?: ProjectTab, documentKey?: string]
}>()
const paneId = useId()
const domId = (id: string) => props.embedded || props.managed ? `${paneId}-${id}` : id
const paneRoot = ref<HTMLElement>()
const composerDock = ref<HTMLElement>()
const dockHeight = ref(0)
let dockObserver: ResizeObserver | undefined
let mounted = false
let disposed = false

const installation = useInstallationContext()
const modelSelection = useModelSelection()
const modelOverride = ref<string>()
const explicitModel = computed(() => modelOverride.value ?? activeSession.value?.config?.model ?? '')
const channelConversation = computed(() => isChannelConversation(activeSession.value))
const inheritedModel = computed(() => activeSession.value?.inferenceDefaults?.model ?? (channelConversation.value ? '' : modelSelection?.current.value ?? ''))
const inheritedReasoning = computed(() => ({
  ...(channelConversation.value ? {} : modelSelection?.defaultReasoning?.value ?? {}),
  ...activeSession.value?.inferenceDefaults,
  contextWindow: activeSession.value?.inferenceDefaults?.contextWindow ?? modelSelection?.defaultReasoning?.value.contextWindow,
}))
const conversationModel = computed(() => explicitModel.value || inheritedModel.value)
const providerReadiness = useProviderReadiness()
function readinessForModel(model: string) {
  return providerReadiness?.enabled.value
    ? providerReadinessMessage(providerReadiness.status.value, providerReadiness.checking.value, providerReadiness.error.value, model) : ''
}
const providerNotice = computed(() => readinessForModel(conversationModel.value))
const providerSendBlocked = computed(() => providerBlocksSubmission(providerNotice.value, answeringQuestion.value, queueModifier.value))
// Only admission itself must be serialized with a settings write. A running
// turn (including one waiting for a call) already owns its inference settings.
const inferenceLocked = computed(() => (isDirectChat.value && !canStartTurn.value) || !!modelSelection?.disabled.value || submissionBusy.value || pickingContext.value
  || isExecution.value || !!viewingPhysicalId.value || (channelConversation.value && !activeSession.value?.inferenceDefaults))
if (modelSelection) provideModelSelection({
  ...modelSelection, current: conversationModel,
  inherited: inheritedModel,
  defaultReasoning: inheritedReasoning,
  inheriting: computed(() => !explicitModel.value),
  disabled: inferenceLocked,
  select: (model, patch) => changeConversationSettings({ model: model.trim() || null, ...patch }),
})
const foldersClient = createFoldersClient(props.apiBase)
const draftFolder = shallowRef<FolderRecord | undefined>(props.initialFolder)
const draft = shallowRef<ReturnType<typeof createFolderChatDraft> | ReturnType<typeof createRemoteChatDraft>>(createFolderChatDraft(foldersClient, props.initialFolder))
const draftRemote = computed(() => 'remote' in draft.value ? draft.value.remote : undefined)
const currentWorkdir = ref<SessionDetails['workdir']>()
const desktopPreview = ref(false)
const desktop = shallowRef<{ key: symbol; identity: string; node: string; label: string }>()
const desktopControl = shallowRef<ChatRequestControl>()
const remoteConversation = computed(() => !activeSessionId.value ? !!draftRemote.value : currentWorkdir.value?.kind === 'remote')
const conversationNodeId = computed(() => !activeSessionId.value ? draftRemote.value?.nodeId : currentWorkdir.value?.nodeId)
const isSameMachineAsExecution = computed(() =>
  remoteConversation.value
    ? installation.value.mode === 'child' && !!conversationNodeId.value && conversationNodeId.value === installation.value.localNodeId
    : installation.value.mode === 'main')
const contextItems = ref<ChatContextItem[]>([])
const messageAttachmentsDraft = ref<PendingChatAttachment[]>([])
const pendingAttachments = computed({
  get: () => inlineAsk.value ? inlineDraft.value?.composers[inlineTarget.value]?.attachments ?? [] : messageAttachmentsDraft.value,
  set: (attachments: PendingChatAttachment[]) => {
    if (!inlineAsk.value) messageAttachmentsDraft.value = attachments
    else {
      const target = inlineDraft.value?.composers[inlineTarget.value]
      if (target) target.attachments = attachments
    }
  },
})
const messageQuality = ref<PhotoQuality>('original')
const photoQuality = computed({
  get: () => inlineAsk.value ? inlineDraft.value?.composers[inlineTarget.value]?.quality ?? 'original' : messageQuality.value,
  set: (quality: PhotoQuality) => {
    if (!inlineAsk.value) messageQuality.value = quality
    else {
      const target = inlineDraft.value?.composers[inlineTarget.value]
      if (target) target.quality = quality
    }
  },
})
const composerImages = computed(() => pendingAttachments.value.filter(item => item.kind === 'image').map(item => ({
  key: item.key, label: item.file.name, reference: imageAttachmentReference(item), previewUrl: item.previewUrl,
})))
function previewComposerImage(key: string) {
  const item = pendingAttachments.value.find(item => item.key === key)
  if (item?.previewUrl) openImagePreview({ src: item.previewUrl, name: item.file.name })
}
const imageEditsBusy = ref(new Set<string>())
const attachmentDropTarget = ref(false)
const composerError = ref('')
const deletion = ref<SessionDeletionTarget>()
const preparingSend = ref(false)
const submittingMessage = ref(false)
const pickingContext = ref(false)
const pastingFiles = ref(false)
const attachmentInput = ref<HTMLInputElement>()
const canAttachFiles = computed(() => !desktop.value && (canStartTurn.value || canReplyToMember.value) && (!inlineAsk.value || inlineTarget.value >= 0) && (!activeSessionId.value || !!currentWorkdir.value) && typeof File === 'function' && typeof FormData === 'function')
const canPickContext = computed(() => canStartTurn.value && !inlineAsk.value && (!activeSessionId.value || !!currentWorkdir.value) && isSameMachineAsExecution.value && !!window.shadowDesktop?.chatContext)
const canOpenComposerPopover = computed(() => canAttachFiles.value || canPickContext.value)
const composerPopoverTitle = computed(() =>
  remoteConversation.value ? t('Add images, audio or video (not copied to the selected device)')
    : canAttachFiles.value && canPickContext.value
    ? t('Add files or folders')
    : canAttachFiles.value
    ? t('Add files, or use the local Main desktop app to attach folders')
    : t('Folder context requires the local Main desktop app'))
const canSend = computed(() => (!desktop.value || answeringQuestion.value || (desktopValid.value && !requestBusy.value)) && (canStartTurn.value || canReplyToMember.value) && !mobilePreview?.value?.length && (inlineAsk.value || canReplyToMember.value
  ? (!inlineAsk.value || inlineTarget.value >= 0) && (inputText.value.trim().length > 0 || pendingAttachments.value.length > 0)
  : !awaitingAskSnapshot.value && !providerSendBlocked.value && !modelSelection?.loading.value && !modelSelection?.error.value && !isExecution.value && (!props.embedded || !!activeSession.value) && canSendChatMessage(
  inputText.value,
  contextItems.value.length + manuallyAttachedReferences.value.length + (answeringQuestion.value ? 0 : otioReferences.value.length + gltfReferences.value.length) + (selectedWorkflowReference.value ? 1 : 0),
  pendingAttachments.value.length,
)) && !submissionBusy.value && !currentRequest.value?.state.stopping
  && !pickingContext.value && !pastingFiles.value && !savingSettings.value && imageEditsBusy.value.size === 0)
let sendRequest: AbortController | undefined
// Keep a submitted POST readable through navigation: its receipt is the only safe cancellation target.
let realtimeSubmission: { controller: AbortController; control: ChatRequestControl } | undefined
function leaveSubmission() {
  if (realtimeSubmission && realtimeSubmission.controller === sendRequest) {
    void realtimeSubmission.control.stop()
    return
  }
  if (!(currentRequest.value?.state.phase === 'submitting' && currentRequest.value.state.stopping)) sendRequest?.abort()
}
let inlineAttachmentUpload: AbortController | undefined
let historyRequest: AbortController | undefined
let olderDirectRead: AbortController | undefined
const { activeSessionId, selectedMode, requestSession, selectSession, inspectExecution, restoreSession } = useConversationNavigation({
  props, router, emit, sessions: () => allSessions.value,
  reset: resetConversation,
  refresh: () => { void projectLease?.read(); void loadCurrentSession() },
  mounted: () => mounted,
  newDraft: () => createNewWebChat(undefined, false),
})
provide(historyImageScopeKey, computed(() => ({ apiBase: props.apiBase, sessionId: activeSessionId.value || '' })))
// A local scratch ID is client-generated. Main confirms persistence through
// admission (including a retry) or session discovery. Folder and remote
// preparation already create a session, so their 404s are real deletions.
const unpersistedDrafts = ref(new Set<string>())
// Only this pane's own allocation may precede discovery (including folder and remote drafts).
const allocatedDraftId = ref('')
const sessionReadable = computed(() => !!activeSessionId.value && !unpersistedDrafts.value.has(activeSessionId.value))
const homeCache = inject(HomeTreeCacheKey, createHomeTreeCache, true)
provide(HomeTreeCacheKey, homeCache)
const expectedHome = computed(() => homeCache.expectsHome({ apiBase: props.apiBase, sessionId: activeSessionId.value }))
const requestControls = shallowReactive(new Map<string, ChatRequestControl>())
const draftRequest = shallowRef<ChatRequestControl>()
const currentRequest = computed(() => activeSessionId.value ? requestControls.get(activeSessionId.value) : draftRequest.value)
const submissionBusy = computed(() => preparingSend.value || submittingMessage.value
  || currentRequest.value?.state.phase === 'preparing' || currentRequest.value?.state.phase === 'submitting' || !!yieldQuestion.value?.busy)
const fileContextKey = computed(() => JSON.stringify([props.apiBase, activeSessionId.value || (draftRemote.value
  ? ['remote', draftRemote.value.nodeId, draftRemote.value.workdirId ?? null]
  : ['folder', draft.value.folder?.id ?? null])]))
let sessionSelectionGeneration = 0
const isDirectChat = computed(() => {
  const id = activeSessionId.value
  return isDirectConversation(id) && (!props.embedded || !!activeSession.value) && !isExecution.value
})
const composer = ref<InstanceType<typeof MessageComposer>>()
const chatInput = computed<ComposerInput | undefined>(() => composer.value?.editor)
const messagesContainer = ref<HTMLElement>()
const searchOpen = ref(false)
const historyBrowsing = ref(false)
let historyLeftBottom = false
const loadingHistory = ref(!!activeSessionId.value)
const streaming = ref(false)
const streamPhase = ref<WorkingStage>()
const streamContent = ref('')
const streamTimestamp = ref<string>()
const streamResponseContext = shallowRef<ResponseContext>()
const generationFeed = createGenerationFeed()
const hasPreview = computed(() => !!generationFeed.current.value)
// Depend on structural changes only; individual chunks stay inside the leaves.
const previewResponseId = computed(() => generationFeed.current.value?.responseId)
const previewText = computed(() => !!generationFeed.current.value?.text)
const previewSummary = computed(() => !!generationFeed.current.value?.summary)
const previewTools = computed(() => !!generationFeed.current.value?.tools.length)
const streamTimelineKey = ref<string>()
const liveKey = (id: string, kind: 'body' | 'tools') => JSON.stringify([activeSessionId.value, kind, id])
const pendingBatch = { end: -1, entries: [], files: 0, incomplete: false }
const streamMedia = ref<string[]>([])
const streamingToolCallData = ref<{ name: string; arguments: Record<string, unknown> } | null>(null)
// Drafts isolate their composer storage by draft owner key so two unsent drafts
// in the same Project (e.g. a dirty draft and a fresh empty draft or an OTIO review)
// never overwrite or clear each other's text.
const scratchComposerKey = computed(() => composerDraftKey(props.apiBase, props.projectId ?? '', props.managed && editorOwner ? `draft:${editorOwner}` : (props.takeOtioReference ? `draft:${editorOwner}` : '')))
const composerKey = computed(() => activeSessionId.value
  ? composerDraftKey(props.apiBase, props.projectId ?? '', activeSessionId.value) : scratchComposerKey.value)
// Replacing a scratch draft or switching its folder may reuse the same composer storage key.
const composerBox = ref<HTMLElement>()
const audioDraftRevision = ref(0)
watch([draft, () => props.draftRevision], () => { if (!activeSessionId.value) audioDraftRevision.value++ }, { flush: 'sync' })
const mobileOffline = inject(mobileOfflineKey, null)
const mobileDirectory = inject(mobileDirectoryKey, null)
const mobileProject = () => props.projectId || liveProjectId(props.apiBase)
const mobileTitle = () => mobileDirectory?.title(mobileProject(), activeSessionId.value)
const composerDraft = mobileOffline
  ? useMobileDraft(mobileOffline, mobileProject, () => activeSessionId.value || mobileScratchKey(editorOwner,
    draft.value.folder?.id, draftRemote.value?.nodeId, draftRemote.value?.workdirId),
    () => !props.embedded && !props.inspection && (activeSessionId.value ? !!mobileTitle() : !!mobileDirectory?.has(mobileProject())))
  : useComposerDraft(composerKey, () => window.localStorage)
const referenceDraft = useInputReferenceDraft(composerKey)
const inputReferences = referenceDraft.items
const otioReferenceDraft = useOtioReferenceDraft(composerKey)
const otioReferences = otioReferenceDraft.items
const gltfReferenceDraft = useGltfReferenceDraft(composerKey)
const gltfReferences = gltfReferenceDraft.items
const gltfChips = computed(() => gltfReferenceChips(gltfReferences.value))
const initialOtioReference = props.takeOtioReference?.()
if (initialOtioReference) otioReferenceDraft.append(initialOtioReference)
const workflowReferenceHub = inject(WorkflowInputReferencesKey, undefined)
// Dynamic selection is never stored in the per-conversation attachment draft.
// Resolving against the current editor lease prevents stale targets and child injection.
const selectedWorkflowReference = computed(() => !props.embedded && !props.inspection && canStartTurn.value
  && !viewingPhysicalId.value && !isExecution.value
  ? workflowReferenceHub?.selection?.(props.projectId || liveProjectId(props.apiBase), editorOwner, activeSessionId.value) : undefined)
const selectedWorkflowReferenceKey = computed(() => selectedWorkflowReference.value && inputReferenceKey(selectedWorkflowReference.value.reference))
const manuallyAttachedReferences = computed(() => inputReferences.value.filter(item => inputReferenceKey(item.reference) !== selectedWorkflowReferenceKey.value))
function removeInputReference(key: string) {
  inputReferences.value = inputReferences.value.filter(item => inputReferenceKey(item.reference) !== key)
}
function clearWorkflowReference() {
  if (selectedWorkflowReferenceKey.value) removeInputReference(selectedWorkflowReferenceKey.value)
  workflowReferenceHub?.clearSelection?.()
}
const inputText = computed({
  get: () => inlineAsk.value ? inlineDraft.value?.composers[inlineTarget.value]?.text ?? '' : composerDraft.text.value,
  set: (text: string) => {
    if (!inlineAsk.value) composerDraft.text.value = text
    else {
      const target = inlineDraft.value?.composers[inlineTarget.value]
      if (target) target.text = text
    }
  },
})
onMounted(autoResize)
const slashMenu = ref<InstanceType<typeof SlashCommandMenu>>()
const sessionReferenceMenu = ref<InstanceType<typeof SessionReferenceMenu>>()
const composerFocused = ref(false)
const composerComposing = ref(false)
const queueModifier = ref(false)
const yieldQuestion = ref<InstanceType<typeof YieldQuestion>>()
const activeAsk = shallowRef<AskRequest | null>(null)
const inlineConfirmation = shallowRef<InlineAskConfirmation | null>(null)
const inlineDraft = ref<{
  requestId: string; focused?: number; answers: (InlineAskAnswer | undefined)[];
  composers: { text: string; attachments: PendingChatAttachment[]; quality?: PhotoQuality }[];
}>()
const previousPhysicalId = ref<string | null>(null)
const viewingPhysicalId = ref<string | null>(null)
const allSessions = shallowRef<SidebarSession[]>([])
const sessionsLoading = ref(false)
const sessionsError = ref('')
const collapsedSessions = reactive(new Set<string>())
const expandedThinking = reactive(new Set<number>())
const inlineAsk = computed(() => answeringQuestion.value && isInlineAskRequest(activeAsk.value) ? activeAsk.value : null)
const inlineTarget = computed(() => inlineDraft.value ? inlineAnswerTarget(inlineDraft.value.answers, inlineDraft.value.focused) : -1)
const inlineDraftKey = computed(() => inlineAsk.value ? `${composerKey.value}:ask:${inlineAsk.value.id}:${inlineTarget.value}` : composerKey.value)
// Do not dispatch a normal turn in the gap between the waiting notification
// and the authoritative /ask snapshot (including after a just-answered round).
const awaitingAskSnapshot = computed(() => isDirectChat.value && sessionStage.value === 'waiting' && !activeAsk.value)
const answeringQuestion = computed(() => selectedChatMatches.value && isDirectChat.value && !viewingPhysicalId.value && sessionStage.value === 'waiting'
  && activeAsk.value?.sessionId === activeSessionId.value && activeAsk.value.recipient.kind === 'user')
async function focusQuestionComposer() {
  await nextTick()
  chatInput.value?.focus({ preventScroll: true })
}
const composerSelection = reactive({ start: 0, end: 0 })
function updateComposerSelection() {
  composerSelection.start = chatInput.value?.selectionStart ?? 0
  composerSelection.end = chatInput.value?.selectionEnd ?? 0
}
async function completeSessionReference(text: string, caret: number) {
  await completeSlashCommand(text)
  chatInput.value?.setSelectionRange(caret, caret)
  updateComposerSelection()
}
async function completeSlashCommand(text: string) {
  inputText.value = text
  await nextTick()
  chatInput.value?.focus({ preventScroll: true })
  chatInput.value?.setSelectionRange(text.length, text.length)
  updateComposerSelection()
  autoResize()
}
const mobileSidebarOpen = ref(false)

// ── Shared session activity ────────────────────────────────────────────────
const sessionStages = shallowRef<Record<string, SessionStage>>({})
const activeRequestIds = ref<Record<string, string>>({})
const sessionRecoveries = ref<Record<string, SessionRecovery>>({})
const currentRecovery = computed(() => activeSessionId.value ? sessionRecoveries.value[activeSessionId.value] : undefined)
const stageError = ref('')
// Outside streaming, selection doesn't change the underlying stages. Keep the
// directory-wide execution projections separate from the active owner lookup.
const liveStages = computed(() => resolveDisplayedStages(
  sessionStages.value, activeSessionId.value, streaming.value, streamPhase.value,
))
const displayedSessionStages = computed(() => executionStages(allSessions.value, liveStages.value))
const subagentsByOwner = computed(() => activeSubagentsByOwner(allSessions.value, displayedSessionStages.value))
const activeSubagents = computed(() => subagentsByOwner.value.get(activeSessionId.value) ?? [])
const sessionStage = computed<SessionStage | null>(() =>
  activeSessionId.value ? (displayedSessionStages.value[activeSessionId.value] ?? null) : null,
)
const sessionWorking = computed(() => isWorkingStage(sessionStage.value))
const showWorkingStatus = computed(() => {
  if (!sessionWorking.value) return false
  if (isWaitingStage(sessionStage.value) || historyBrowsing.value) return true
  if (previewText.value || previewTools.value || previewSummary.value || streamContent.value) return false
  const last = historyRows.value.at(-1)
  return !last || !runningGroup(last.idx)
})
const activeSubagentActivity = computed(() => summarizeSubagents(activeSubagents.value, displayedSessionStages.value))
const conversationTabActivity = computed<ConversationActivity | undefined>(() => activeSessionId.value ? {
  stage: conversationIconStage(sessionStage.value, activeSession.value?.completed),
  hasCron: activeSession.value?.hasCron,
  hasBackgroundTasks: activeSession.value?.hasBackgroundTasks,
  subagents: activeSubagentActivity.value,
} : undefined)
const activeSubagentDetails = computed(() => activeSubagents.value.map(agent => agent.label).join(' · '))
const composerWorking = computed(() => !viewingPhysicalId.value && (isAnimatingStage(sessionStage.value)
  || activeSubagentActivity.value.running > 0))
const awaitingCall = computed(() => sessionStage.value === 'waiting-for-call')
const requestBusy = computed(() => preparingSend.value || streaming.value || sessionWorking.value || sessionStage.value === 'pending'
  || !!currentRequest.value && currentRequest.value.state.phase !== 'finished')
const showComposerSend = computed(() => !requestBusy.value || canSend.value || queueModifier.value || answeringQuestion.value)
async function stopCurrentRequest(): Promise<void> {
  if (!selectedChatMatches.value || !requestBusy.value) return
  if (desktop.value) composer.value?.cancelAudio()
  let control = currentRequest.value
  if ((!control || control.state.phase === 'finished') && activeSessionId.value) {
    control = createChatRequestControl(props.apiBase, () => {}, fetch, activeSessionId.value, activeRequestIds.value[activeSessionId.value])
    requestControls.set(activeSessionId.value, control)
  }
  await control?.stop()
  void refreshSessionActivity()
}
const acknowledgedRecoveryId = ref('')
function acknowledgeRecovery(event: Event, recoveryId: string): void {
  if (event.target instanceof HTMLInputElement) acknowledgedRecoveryId.value = event.target.checked ? recoveryId : ''
}
async function resumeCurrentRequest(): Promise<void> {
  const sessionId = activeSessionId.value
  const recovery = currentRecovery.value
  if (desktop.value || !sessionId || !recovery || requestBusy.value || !canStartTurn.value
    || savingSettings.value || pickingContext.value) return
  if (providerNotice.value) return
  const generation = sessionSelectionGeneration
  const control = createChatRequestControl(props.apiBase, () => {})
  requestControls.set(sessionId, control)
  composerError.value = ''
  if (!eventStream) connectEventStream(sessionId.replace('web:', ''))
  try {
    if (!eventStream) throw new Error(t('Live updates are unavailable. Retry before continuing the request.'))
    await eventStream.ready()
    if (generation !== sessionSelectionGeneration || sessionId !== activeSessionId.value || !canStartTurn.value
      || currentRecovery.value?.id !== recovery.id) { control.finish(); return }
    await resumeChatRequest(props.apiBase, sessionId, recovery.id, control, undefined, acknowledgedRecoveryId.value === recovery.id)
    if (control.state.requestId && finishedRequests.has(control.state.requestId)) control.finish()
    if (sessionRecoveries.value[sessionId]?.id === recovery.id) delete sessionRecoveries.value[sessionId]
    if (generation === sessionSelectionGeneration) {
      void loadSessionList()
      void loadCurrentSession()
    }
  } catch (error) {
    if (control.state.phase === 'preparing') control.finish()
    if (generation === sessionSelectionGeneration) {
      composerError.value = error instanceof Error ? error.message : t('Could not continue this conversation. Refresh and retry.')
    }
  } finally {
    if (generation === sessionSelectionGeneration) void refreshSessionActivity()
  }
}
function handleYieldCancelled(sessionId: string): void {
  if (activeSessionId.value !== sessionId) return
  // The yield endpoint has requested a real abort. Keep the reader and busy
  // state until the terminal event or a fresh server activity read confirms it.
  void refreshSessionActivity()
}
const sessionsById = computed(() => firstSessionIndex(allSessions.value))
const activeSession = computed(() => sessionsById.value.get(activeSessionId.value))
// Direct chat identifies the history/feed protocol, not permission to start turns.
// Never infer a writable conversation from a URL while its summary is unresolved.
const selectedChatMatches = computed(() => {
  const requested = props.managed || props.embedded ? props.sessionId : route.params.sessionId
  return requested === activeSessionId.value || (!requested && (!activeSessionId.value || allocatedDraftId.value === activeSessionId.value))
})
const coordinatorId = computed(() => activeSession.value?.mode === 'session' ? activeSession.value.teamParentSessionId : undefined)
const memberChat = computed(() => isDirectChat.value && !!coordinatorId.value)
const canStartTurn = computed(() => selectedChatMatches.value && !viewingPhysicalId.value && !isExecution.value && (
  !activeSessionId.value ? !props.embedded : isDirectChat.value && !memberChat.value
    && (!!activeSession.value || allocatedDraftId.value === activeSessionId.value || unpersistedDrafts.value.has(activeSessionId.value))
))
const canReplyToMember = computed(() => memberChat.value && answeringQuestion.value)
function openCoordinator() {
  const id = coordinatorId.value
  if (!selectedChatMatches.value || !id || id === activeSessionId.value || !memberChat.value) return
  if (props.embedded) void router.push({ name: 'chat', params: { projectId: props.projectId || liveProjectId(props.apiBase), sessionId: id } })
  else requestSession(id)
}
const childrenByParent = computed(() => {
  const children = new Map<string, SidebarSession[]>()
  for (const session of allSessions.value) {
    const parent = session.parentSessionId
    if (parent == null) continue
    const list = children.get(parent)
    if (list) list.push(session)
    else children.set(parent, [session])
  }
  return children
})
const activeChildren = computed(() => childrenByParent.value.get(activeSessionId.value) ?? [])
const activeTouchedFolderIds = computed<string[]>(() => {
  const rootId = activeSessionId.value
  if (!rootId) return []
  const primaryFolderId = activeSession.value?.folderId
  const seen = new Set<string>(primaryFolderId ? [primaryFolderId] : [])
  const result: string[] = []
  const add = (folderId?: string) => {
    if (!folderId || seen.has(folderId)) return
    seen.add(folderId)
    result.push(folderId)
  }
  for (const folderId of activeSession.value?.touchedFolderIds ?? []) add(folderId)
  const visited = new Set<string>([rootId])
  const queue = [rootId]
  for (let i = 0; i < queue.length; i++) {
    for (const child of childrenByParent.value.get(queue[i]!) ?? []) {
      if (visited.has(child.sessionId)) continue
      visited.add(child.sessionId)
      queue.push(child.sessionId)
      add(child.folderId)
      for (const folderId of child.touchedFolderIds ?? []) add(folderId)
    }
  }
  return result
})
const isExecution = computed(() => !!activeSessionId.value && isOneShot({ mode: activeSession.value?.mode ?? selectedMode.value }))
const isCall = computed(() => !!activeSessionId.value && (activeSession.value?.mode ?? selectedMode.value) === 'call')
const executionParent = computed(() => allSessions.value.find(session =>
  session.sessionId === activeSession.value?.parentSessionId && isOneShot(session)))
const activeSessionName = computed(() => {
  const session = activeSession.value
  if (session?.label && session.label !== session.sessionId && session.label !== session.sessionId.replace('web:', '')) return session.label
  return messages.value.find(isUserMessage)?.content.trim().split('\n')[0] || t('Conversation')
})
const detailsRevision = ref(0)
const turnRevision = ref(0)
const settingsOverride = ref<ConversationSettings>()
const pendingDraftSettings = ref<ConversationSettings>()
const reasoningSettings = computed<ReasoningSettings>(() => settingsOverride.value ?? activeSession.value?.config ?? {})
const savingSettings = ref(false)
const settingsError = ref('')
let settingsRequest: AbortController | undefined
const draftSettingsKey = computed(() => createDraftSettingsKey(props.apiBase, props.projectId ?? '',
  props.managed ? props.initialFolder?.id : draftFolder.value?.id, !!props.openRemote))

function restoreDraftSettings(): void {
  if (activeSessionId.value) return
  try {
    const settings = loadDraftSettings(window.localStorage, draftSettingsKey.value)
    settingsOverride.value = pendingDraftSettings.value = settings
    modelOverride.value = settings?.model ?? ''
  } catch (cause) {
    settingsError.value = t('Could not restore draft settings: {value1}', { value1: cause instanceof Error ? cause.message : String(cause) })
  }
}
onMounted(restoreDraftSettings)

async function changeReasoningSettings(patch: ReasoningSettings): Promise<void> {
  await changeConversationSettings(patch)
}

const effort = ref<InstanceType<typeof ComposerEffort>>()

async function changeConversationSettings(patch: ConversationSettings): Promise<void> {
  if (inferenceLocked.value || savingSettings.value || ('contextWindow' in patch && requestBusy.value)) return
  if ((!('model' in patch) || (patch.model ?? null) === (explicitModel.value || null))
    && (!('thinking' in patch) || (patch.thinking?.type ?? null) === (reasoningSettings.value.thinking?.type ?? null))
    && (!('contextWindow' in patch) || (patch.contextWindow ?? null) === (reasoningSettings.value.contextWindow ?? null))
    && (!('reasoningEffort' in patch) || (patch.reasoningEffort ?? null) === (reasoningSettings.value.reasoningEffort ?? null))) return
  settingsError.value = ''
  if (!activeSessionId.value) {
    const settings = { ...pendingDraftSettings.value, ...patch }
    try {
      saveDraftSettings(window.localStorage, draftSettingsKey.value, settings)
      settingsOverride.value = pendingDraftSettings.value = settings
      modelOverride.value = settings.model ?? ''
    } catch (cause) {
      settingsError.value = t('Could not save draft settings: {value1}', { value1: cause instanceof Error ? cause.message : String(cause) })
    }
    return
  }
  const sessionId = activeSessionId.value
  const controller = new AbortController()
  settingsRequest = controller
  savingSettings.value = true
  try {
    const settings = await updateSessionSettings(props.apiBase, sessionId, patch, controller.signal)
    if (controller.signal.aborted) return
    settingsOverride.value = settings
    detailsRevision.value++
    modelOverride.value = settings.model ?? ''
    allSessions.value = allSessions.value.map(session => session.sessionId === sessionId ? {
      ...session, config: { ...session.config, contextWindow: settings.contextWindow ?? undefined, model: settings.model ?? undefined, thinking: settings.thinking ?? undefined, reasoningEffort: settings.reasoningEffort ?? undefined },
    } : session)
  } catch (cause) {
    if (!controller.signal.aborted) settingsError.value = cause instanceof Error ? cause.message : t('Could not save conversation settings. Please try again.')
  } finally {
    if (settingsRequest === controller) { settingsRequest = undefined; savingSettings.value = false }
  }
}
let lastReadonlyRefresh = 0

let activityRefreshRequest: typeof currentRequest.value
let activityRefreshActive = false
let activityRefreshSessionId = ''

async function refreshSessionActivity(): Promise<void> {
  activityRefreshRequest = currentRequest.value
  activityRefreshActive = activityRefreshRequest?.state.phase === 'active' || streaming.value
  activityRefreshSessionId = activeSessionId.value
  await projectLease?.activity.refresh()
  const snapshot = projectLease?.activity.state.value
  if (snapshot) applySessionActivity(snapshot, activityRefreshRequest, activityRefreshActive, activityRefreshSessionId)
}

function applySessionActivity(
  snapshot: NonNullable<ProjectLiveLease['activity']['state']['value']>,
  observedRequest: typeof currentRequest.value, observedActive: boolean, observedSessionId: string,
): void {
  const { stages, activeRequestIds: identities, recoveries } = snapshot
  const previous = sessionStages.value[activeSessionId.value]
  const previousRecoveryId = sessionRecoveries.value[activeSessionId.value]?.id
  const activeId = activeSessionId.value
  const stage = activeId ? stages[activeId] : undefined
  const identity = activeId ? identities[activeId] : undefined
  const recovery = activeId ? recoveries[activeId] : undefined
  sessionStages.value = stages
  allSessions.value = withCallActivity(allSessions.value, stages)
  activeRequestIds.value = { ...identities }
  sessionRecoveries.value = { ...recoveries }
  stageError.value = ''
  const current = currentRequest.value
  const settledCurrent = !sendRequest && !!activeId && isSettledRequestActivity(stage, identity) && (
    observedActive && observedRequest === current && observedSessionId === activeId
    || activityRefreshActive && activityRefreshRequest === current && activityRefreshSessionId === activeId
    || (current?.state.phase === 'active' || streaming.value) && (
      isWorkingStage(previous)
      || !!current?.state.stopping
      || !!recovery && recovery.id !== previousRecoveryId
    )
  )
  if (settledCurrent) {
    activityRefreshActive = false
    current?.finish()
    streaming.value = false
    bgStreamState = { accumulated: '' }
    streamRequestId = undefined
    resetStreamPresentation()
    streamPhase.value = undefined
    streamingToolCallData.value = null
    if (isDirectChat.value) refreshDirectHistory()
  }
  const latestCurrent = currentRequest.value
  if (!sendRequest && identity && isWorkingStage(stage)
    && (!latestCurrent || latestCurrent.state.phase === 'finished'
      || latestCurrent.state.phase === 'active' && latestCurrent.state.requestId !== identity)) {
    // A different active input confirms the old one ended, even if its
    // terminal event was missed. Never forward its pending Stop to this input.
    const error = latestCurrent?.state.error
    latestCurrent?.finish()
    const restored = createChatRequestControl(props.apiBase, () => {}, fetch, activeId, identity)
    if (error) restored.state.error = error
    requestControls.set(activeId, restored)
  }
  if (conversationDocumentVisible.value && activeSessionId.value && activeSession.value && !isDirectChat.value && !viewingPhysicalId.value && !historyRequest
    && shouldRefreshReadonlyHistory(stages[activeSessionId.value], previous, Date.now() - lastReadonlyRefresh)) {
    void loadReadonlySession(true)
  }
}

// Commands and cached panes share the application's one realtime connection.
let eventStream: LiveSubscription | null = null
const conversationStart = shallowRef<ConversationStartState>()
provide(conversationStartKey, computed(() => {
  const sessionId = activeSessionId.value
  if (!sessionId) return undefined
  const scope = { apiBase: props.apiBase, sessionId }
  if (viewingPhysicalId.value) return { ...scope, phase: 'http' }
  const state = conversationStart.value
  return state?.apiBase === scope.apiBase && state.sessionId === sessionId ? state : { ...scope, phase: 'pending' }
}))
function startData(value: Record<string, unknown>, sessionId: string): ConversationStartData {
  const data: ConversationStartData = {}
  try { if (value.details !== undefined) data.details = parseSessionDetails(value.details, sessionId) } catch { /* optional resource */ }
  try { if (value.work !== undefined) data.work = parseWorkView(value.work) } catch { /* optional resource */ }
  if (isRecord(value.botSetup) && typeof value.botSetup.pending === 'boolean') data.botSetup = { pending: value.botSetup.pending }
  const followUp = value.followUp
  if (followUp === null) data.followUp = null
  else if (isRecord(followUp) && typeof followUp.next === 'string' && typeof followUp.after === 'number'
    && Number.isFinite(followUp.after)
    && (followUp.nextRun === null || typeof followUp.nextRun === 'string' && Number.isFinite(Date.parse(followUp.nextRun)))) {
    data.followUp = { next: followUp.next, after: followUp.after, nextRun: followUp.nextRun }
  }
  if (Array.isArray(value.scheduledTasks) && value.scheduledTasks.every(task => isRecord(task) && typeof task.id === 'string'
    && typeof task.name === 'string' && typeof task.task === 'string' && typeof task.schedule === 'string' && typeof task.enabled === 'boolean'
    && (task.nextRun === null || typeof task.nextRun === 'string' && Number.isFinite(Date.parse(task.nextRun))))) {
    data.scheduledTasks = value.scheduledTasks as NonNullable<ConversationStartData['scheduledTasks']>
  }
  const bg = value.backgroundTasks
  if (isRecord(bg) && bg.sessionId === sessionId && Number.isSafeInteger(bg.total) && typeof bg.total === 'number' && bg.total >= 0
    && Array.isArray(bg.tasks) && bg.tasks.length === Math.min(bg.total, 100) && bg.tasks.every(task => isRecord(task)
      && task.sessionId === sessionId && typeof task.id === 'string' && typeof task.title === 'string' && typeof task.createdAt === 'string'
      && ['process', 'tool', 'subagent'].includes(String(task.kind)) && ['running', 'cancelling'].includes(String(task.status)))) {
    data.backgroundTasks = bg as unknown as NonNullable<ConversationStartData['backgroundTasks']>
  }
  return data
}
let firstSocketSnapshot: { chat: Record<string, unknown>; inputDelivery: ChatInputDelivery[]; replacing?: ReturnType<typeof generationFeed.committing> } | undefined
// Delivery is independent of the recent history window and survives consuming
// that window. Invalidations clear it until the next ordered WS snapshot.
let socketInputDelivery: ChatInputDelivery[] | undefined
let socketHistoryFallback = false
let pinnedReadonlyHistory = false
// Independent of queued ACKs: an event following an ACK still needs a read.
let readonlyHistoryDirty = false
let readonlyHistoryBlocked: 'removed' | 'denied' | undefined
let historyGeneration = 0
const socketSnapshotRefresh = createConversationSnapshotRefresh()
let historySnapshot: ReturnType<typeof createInitialLiveSnapshot> | undefined
let eventStreamKey = ''
let bgStreamState: StreamState = { accumulated: '' }
let streamRequestId: string | undefined
const finishedRequests = new Set<string>()
let directRefreshPending = false
let directRefreshTimer: ReturnType<typeof setTimeout> | undefined

function wantsLiveChat(): boolean {
  return paneActive.value || !!currentRequest.value && currentRequest.value.state.phase !== 'finished'
}

function refreshDirectHistory(): void {
  directRefreshPending = true
  if (disposed || !paneActive.value || !sessionReadable.value || viewingPhysicalId.value
    || sendRequest || historyRequest || directRefreshTimer !== undefined) return
  directRefreshTimer = setTimeout(() => {
    directRefreshTimer = undefined
    if (disposed || !paneActive.value || !sessionReadable.value || viewingPhysicalId.value
      || sendRequest || historyRequest || !directRefreshPending) return
    directRefreshPending = false
    void loadDirectChat(true)
  }, 50)
}

function blockReadonlyHistory(reason: 'removed' | 'denied'): void {
  readonlyHistoryBlocked = reason
  historyGeneration++
  firstSocketSnapshot = undefined
  socketInputDelivery = undefined
  socketHistoryFallback = readonlyHistoryDirty = false
}

function drainSocketHistory(): boolean {
  const pending = firstSocketSnapshot || socketHistoryFallback || (readonlyHistoryDirty && !isDirectChat.value)
  if (!pending || disposed || !paneActive.value || readonlyHistoryBlocked
    || sendRequest || historyRequest || viewingPhysicalId.value || !sessionReadable.value) return false
  if (isDirectChat.value) void loadDirectChat(true)
  else void loadReadonlySession(true)
  return true
}

function resumeHistory(): void {
  if (!drainSocketHistory() && directRefreshPending) refreshDirectHistory()
}

function deferFreshHistory(): void {
  // Neither a queued snapshot nor an in-flight open predating this change
  // can satisfy the deferred read. Keep an explicit HTTP fallback, though:
  // that read will start after the submission settles.
  historyGeneration++
  firstSocketSnapshot = undefined
  socketInputDelivery = undefined
  directRefreshPending = true
}

function finishSubmission(controller: AbortController, accepted: boolean): void {
  if (sendRequest !== controller) return
  sendRequest = undefined
  submittingMessage.value = false
  if (accepted) deferFreshHistory()
  resumeHistory()
}

async function refreshSocketHistory(signal: AbortSignal, from?: number, preferHttp = false): Promise<void> {
  // Pagination is an explicit wider-window read, not a conversation reopen.
  // A queued snapshot (or explicit refresh failure) already owns this read.
  if (preferHttp || from !== undefined || firstSocketSnapshot || socketHistoryFallback) return
  await socketSnapshotRefresh.wait(() => eventStream?.refreshConversation?.() === true, signal)
}

function takeSocketHistory(from?: number): typeof firstSocketSnapshot {
  if (from !== undefined) return undefined
  const snapshot = firstSocketSnapshot
  firstSocketSnapshot = undefined
  socketHistoryFallback = false
  return snapshot
}

function connectEventStream(chatId: string, loadingCurrent = false, readonlySessionId?: string): void {
  const projectId = props.projectId ?? liveProjectId(props.apiBase)
  const sessionId = readonlySessionId ?? `web:${chatId}`
  const key = JSON.stringify([props.apiBase, projectId, sessionId])
  const live = livePool.client(props.apiBase)
  if (eventStream && eventStreamKey === key) return
  const canOpenConversation = live.canOpenConversation?.() === true
  if (readonlySessionId && !canOpenConversation) { closeEventStream(); return }
  closeEventStream()
  if (!wantsLiveChat() || disposed || viewingPhysicalId.value && !loadingCurrent) return
  bgStreamState = { accumulated: '' }
  streamRequestId = undefined
  let initial = true
  function refresh() {
    const first = initial
    initial = false
    // An initial load already waiting on readiness owns this snapshot.
    if (!first || !historyRequest) {
      if (readonlyHistoryBlocked || first && (firstSocketSnapshot || socketHistoryFallback)) return
      if (!readonlySessionId && (sendRequest || !sessionReadable.value)) { deferFreshHistory(); return }
      if (eventStream?.refreshConversation?.()) return
      if (readonlySessionId) { if (!historyRequest && paneActive.value) void loadReadonlySession(true) }
      else refreshDirectHistory()
    }
  }
  const snapshot = createInitialLiveSnapshot({
    fallbackMs: canOpenConversation ? 10_000 : undefined, refresh,
    recover() {
      // A new connection may retry HTTP denial, but not a withheld topic.
      if (readonlyHistoryBlocked === 'denied') readonlyHistoryBlocked = undefined
      refresh()
    },
  })
  // Project sessions-topic owns inventory recovery. Keep the readiness read,
  // but do not force a second HTTP inventory refresh from the chat topic.
  const activitySnapshot = createInitialLiveSnapshot({ refresh() {
    void projectLease?.activity.read()
  } })
  // The live client serializes opens; failed ACKs don't carry a generation.
  let openingGeneration = historyGeneration
  const subscription = live.subscribe({ kind: 'chat', projectId, sessionId }, {
    conversationGeneration() { openingGeneration = historyGeneration; return openingGeneration },
    conversationSnapshot(data, generation) {
      if (eventStream !== subscription || activeSessionId.value !== sessionId) return
      // Do not consume the post-admission debounce or resolve its waiter
      // when the ACK belongs to an earlier open on this same subscription.
      if (generation !== undefined && generation !== historyGeneration) return
      if (!isRecord(data) || !isRecord(data.chat) || data.chat.chatId !== chatId || !Array.isArray(data.chat.history)
        || !Array.isArray(data.inputDelivery) || !data.inputDelivery.every(isChatInputDelivery)) return
      // Read-only tasks receive their confirmed response via a history refresh,
      // not the direct accumulator. Retire the old leaf in that same Vue commit.
      const replacing = readonlySessionId && data.generation == null ? generationFeed.committing() : null
      if (!replacing) generationFeed.snapshot(data.generation)
      socketInputDelivery = data.inputDelivery
      readonlyHistoryBlocked = undefined
      socketHistoryFallback = false
      firstSocketSnapshot = { chat: data.chat, inputDelivery: data.inputDelivery, replacing }
      snapshot.received()
      socketSnapshotRefresh.received()
      const started = startData(data, sessionId)
      if (started.details?.workdir) currentWorkdir.value = started.details.workdir
      conversationStart.value = { apiBase: props.apiBase, sessionId, phase: 'socket', data: started }
      drainSocketHistory()
    },
    conversationRefreshFailed() {
      if (eventStream !== subscription || activeSessionId.value !== sessionId) return
      if (readonlyHistoryBlocked && openingGeneration !== historyGeneration) return
      socketInputDelivery = undefined
      firstSocketSnapshot = undefined
      readonlyHistoryBlocked = undefined
      socketHistoryFallback = true
      // An authorized restore can fail to obtain a stable snapshot. Release
      // the initial read to HTTP without waiting for the old readiness timer.
      snapshot.received()
      socketSnapshotRefresh.failed()
      drainSocketHistory()
    },
    reset(reason) {
      if (eventStream !== subscription || activeSessionId.value !== sessionId) return
      if (readonlySessionId && reason === 'project-removed') {
        // A withheld topic is not an authorized HTTP fallback. A fresh open
        // (or explicit restore fallback) will release this pane again.
        blockReadonlyHistory('removed')
        if (!initial) historyRequest?.abort()
      } else if (reason === 'project-restored') readonlyHistoryBlocked = undefined
      socketInputDelivery = undefined
      bgStreamState = { accumulated: '' }
      streamRequestId = undefined
      resetStreamPresentation()
      generationFeed.reset()
      snapshot.reset()
      activitySnapshot.reset()
    },
    reconnected() { snapshot.reconnected(); activitySnapshot.reconnected() },
    event(envelope) {
      if (eventStream !== subscription || activeSessionId.value !== sessionId || viewingPhysicalId.value) return
      const payload = envelope.payload
      // Previews also reach read-only execution panes. They must never invalidate
      // history, admit a request, or enter the authoritative response accumulator.
      if (isRecord(payload) && payload.event === 'generation') {
        if (!envelope.requestId || !finishedRequests.has(envelope.requestId)) generationFeed.event(payload)
        return
      }
      const preview = generationFeed.current.value
      if (preview && isRecord(payload) && (!envelope.requestId || !finishedRequests.has(envelope.requestId))) {
        const awaitingHistory = readonlySessionId && generationFeed.committing()
        if (payload.event === 'turn_finished' && (!payload.turnId || payload.turnId === preview.turnId)
          && (!awaitingHistory || payload.status !== 'completed')) generationFeed.clear()
        if (readonlySessionId && !awaitingHistory && (payload.event === 'response' || payload.event === undefined || payload.event === 'tool_call')) {
          const context = parseResponseContext(payload.responseContext)
          if (!context || context.responseId === preview.responseId) generationFeed.clear()
        }
      }
      if (isRecord(payload) && payload.event === 'conversation_summary') {
        if (isRecord(payload.data)) {
          const state = conversationStart.value
          const baseData = state?.phase === 'socket' && state.apiBase === props.apiBase && state.sessionId === sessionId ? state.data : {}
          const updated = startData(payload.data, sessionId)
          if (updated.details?.workdir) currentWorkdir.value = updated.details.workdir
          conversationStart.value = { apiBase: props.apiBase, sessionId, phase: 'socket', data: { ...baseData, ...updated } }
        }
        return
      }
      if (isRecord(payload) && payload.event === 'turn_finished') turnRevision.value++
      if (isRecord(payload) && payload.event === 'input_delivery_changed') {
        socketInputDelivery = undefined
        snapshot.invalidate()
        return
      }
      if (readonlySessionId && !initial && !readonlyHistoryBlocked
        && (pinnedReadonlyHistory || firstSocketSnapshot && preferPinnedReadonlyHistory(firstSocketSnapshot.chat))) {
        // Recovery still uses the socket. Fence older opens: their ACK must
        // not roll back a faster HTTP refresh for this invalidation.
        historyGeneration++
        readonlyHistoryDirty = true
        drainSocketHistory()
        return
      }
      if (readonlySessionId || isRecord(payload) && payload.event === 'conversation_history_changed') { snapshot.invalidate(); return }
      if (!isStreamPayload(payload)) throw new Error(t('Invalid live conversation payload'))
      if (envelope.requestId && payload.event !== 'session_message' && finishedRequests.has(envelope.requestId)) return
      if (payload.event === 'command_result' && payload.receipt) {
        const requestId = envelope.requestId ?? payload.receipt.id
        finishedRequests.add(requestId)
        if (finishedRequests.size > 64) finishedRequests.delete(finishedRequests.values().next().value!)
        const control = currentRequest.value
        if (control?.state.requestId === requestId) control.finish()
        if (paneActive.value && !historyRequest) {
          messages.value = mergeCommandResults(messages.value, [payload.receipt])
          scrollToBottom()
        }
        detailsRevision.value++
        snapshot.invalidate()
        void loadSessionList()
        return
      }
      if (envelope.requestId && payload.event !== 'turn_finished' && payload.event !== 'session_message') {
        if (streamRequestId && streamRequestId !== envelope.requestId) {
          bgStreamState = { accumulated: '' }
          resetStreamPresentation()
        }
        streamRequestId = envelope.requestId
        const current = currentRequest.value
        if (!current || current.state.phase === 'finished'
          || current.state.phase === 'active' && current.state.requestId !== envelope.requestId) {
          current?.finish()
          requestControls.set(activeSessionId.value, createChatRequestControl(
            props.apiBase, () => {}, fetch, activeSessionId.value, envelope.requestId,
          ))
        }
      }
      if (payload.event === 'turn_finished' && envelope.requestId) {
        finishedRequests.add(envelope.requestId)
        if (finishedRequests.size > 64) finishedRequests.delete(finishedRequests.values().next().value!)
        const control = currentRequest.value
        if (control?.state.requestId === envelope.requestId) control.finish()
      }
      if (payload.event === 'turn_finished') {
        if (streamRequestId === envelope.requestId
          || !streamRequestId && (!currentRequest.value?.state.requestId || currentRequest.value.state.requestId === envelope.requestId)) {
          streaming.value = false
          bgStreamState = { accumulated: '' }
          streamRequestId = undefined
          resetStreamPresentation()
          streamPhase.value = undefined
          streamingToolCallData.value = null
        }
        snapshot.invalidate()
        void refreshSessionActivity()
        return
      }
      const readingOlder = historyRequest !== undefined && historyRequest === olderDirectRead
      if (!paneActive.value || !readingOlder && (historyRequest || directRefreshPending)) {
        if (paneActive.value && (payload.event === 'response' || payload.event === undefined)) {
          streaming.value = true
          if (applyStreamPayload(payload, bgStreamState)) streaming.value = false
        }
        if (payload.done || payload.event === 'session_message') snapshot.invalidate()
        return
      }
      if (payload.event !== 'session_message') streaming.value = true
      else if (readingOlder) snapshot.invalidate()
      if (applyStreamPayload(payload, bgStreamState)) {
        streaming.value = false
        snapshot.invalidate()
        void loadSessionList()
      }
    },
  })
  eventStream = subscription
  eventStreamKey = key
  snapshot.attach(subscription)
  activitySnapshot.attach(subscription)
  historySnapshot = { ...snapshot, dispose() { snapshot.dispose(); activitySnapshot.dispose() } }
}

function closeEventStream(): void {
  if (readonlyHistoryBlocked || pinnedReadonlyHistory && !loadingHistory.value && !isDirectChat.value) historyRequest?.abort()
  generationFeed.reset()
  socketSnapshotRefresh.failed()
  firstSocketSnapshot = undefined
  socketInputDelivery = undefined
  socketHistoryFallback = false
  readonlyHistoryDirty = false
  readonlyHistoryBlocked = undefined
  conversationStart.value = undefined
  historySnapshot?.dispose()
  historySnapshot = undefined
  if (eventStream) {
    eventStream.close()
    eventStream = null
  }
  eventStreamKey = ''
}

function disconnectEventStream(): void {
  closeEventStream()
  finishedRequests.clear()
  clearTimeout(directRefreshTimer)
  directRefreshTimer = undefined
  directRefreshPending = false
  bgStreamState = { accumulated: '' }
  resetStreamPresentation()
}

function autoResize() {
  const el = chatInput.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = el.scrollHeight + 'px'
}

/**
 * Latest compaction summary for the current segment, if any.
 * After a sleep/compact, the new physical session log starts with a
 * synthesized summary_context which is rendered as a `__compaction_summary__`
 * user message (see session-manager.parseSessionLog). We surface it as a
 * dedicated diagnosis card so users can see the full session context the
 * LLM sees on each turn without scrolling through chat history.
 */
const compactionSummary = computed(() => {
  for (const msg of messages.value.slice(timelinePrefixLength.value)) {
    if (msg.isSummary && msg.content) return msg.content
  }
  return ''
})

const diagnosisNavigation = useDiagnosisNavigation({
  route, router, projectId: () => props.projectId || liveProjectId(props.apiBase),
  sessionId: () => activeSessionId.value, embedded: () => !!props.embedded,
})
const diagnosisOpen = ref(false)
const diagnosisTrigger = shallowRef<HTMLElement>()
const conversationDocumentVisible = ref(true)
const knowledgeDocumentVisible = ref(false)
const mobilePreview = mobileOffline && computed(() => {
  if (!mobileOffline.ready.value || props.inspection || props.embedded || !paneActive.value || !props.selectedOwner
    || !loadingHistory.value || messages.value.length || viewingPhysicalId.value || !sessionReadable.value
    || !mobileTitle() || !activeSession.value || sessionsError.value || composerError.value || streaming.value) return
  return mobileOffline.preview(mobileProject(), activeSessionId.value)
})
const composerVisible = computed(() => !mobilePreview?.value?.length && (editorGroups ? conversationDocumentVisible.value : (props.inspection || (route.name !== 'project-board' && route.name !== 'project-settings' && route.name !== 'project-workflows')) && !knowledgeDocumentVisible.value))
function knowledgeNavigation(active: boolean, entryId?: string) {
  knowledgeDocumentVisible.value = active
  emit('knowledge-navigation', active, entryId)
}
const canQuoteSelection = computed(() => canStartTurn.value && !submissionBusy.value)
const diagnosisAvailable = computed(() => sessionReadable.value && paneActive.value && conversationDocumentVisible.value && chatRouteActive.value)
function openDiagnosis(trigger?: HTMLElement) {
  if (!conversationDocumentVisible.value) workbench.value?.showConversation()
  diagnosisTrigger.value = trigger
  diagnosisOpen.value = true
  diagnosisNavigation.selectPanel(true)
}
function closeDiagnosis() {
  diagnosisOpen.value = false
  diagnosisNavigation.selectPanel(false)
}
watch(diagnosisAvailable, available => {
  if (!available) diagnosisOpen.value = false
  else if (diagnosisNavigation.requested.value) diagnosisOpen.value = true
})
watch(diagnosisNavigation.requested, requested => {
  if (requested === false || requested === undefined) diagnosisOpen.value = false
  else if (diagnosisAvailable.value) {
    if (!diagnosisOpen.value) diagnosisTrigger.value = undefined
    diagnosisOpen.value = true
  }
}, { immediate: true })
type BubbleDelivery = ChatInputDelivery['status'] | 'unconfirmed'

const sendNow = computed(() => {
  if (desktop.value || !canStartTurn.value || !sessionReadable.value || props.automationRun) return
  const sessionId = activeSessionId.value
  const apiBase = props.apiBase
  const generation = sessionSelectionGeneration
  return createSendNow(sessionId, path => apiUrl(apiBase, path).toString(), () => {
    if (disposed || generation !== sessionSelectionGeneration || sessionId !== activeSessionId.value
      || apiBase !== props.apiBase || !isDirectChat.value || viewingPhysicalId.value) return
    deferFreshHistory()
    resumeHistory()
  })
})

function sendWaitingInput(row: ChatMsg): void {
  if (!paneActive.value || !waitingInput(row) || !messages.value.some(msg => msg.requestId === row.requestId && waitingInput(msg))) return
  void sendNow.value?.send(row)
}

function deliveryLabel(status: BubbleDelivery): string {
  switch (status) {
    case 'sending': return t('Sending...')
    case 'queue': return t('Queue · Waiting for the current turn')
    case 'steer': return t('Steer · Waiting for the next step')
    case 'failed': return t('Message not delivered')
    case 'unconfirmed': return t('Delivery not confirmed')
  }
}

const pageVisible = ref(!document.hidden)
function pageVisibilityChanged() { pageVisible.value = !document.hidden }
document.addEventListener('visibilitychange', pageVisibilityChanged)
onUnmounted(() => document.removeEventListener('visibilitychange', pageVisibilityChanged))
const canReadReplies = computed(() => pageVisible.value && paneActive.value && conversationDocumentVisible.value && chatRouteActive.value && !diagnosisOpen.value)
const pendingReads = computed(() => unreadReplies(activeSession.value))
const ordinaryConversation = computed(() => !props.inspection && !props.automationRun && !isExecution.value && !isDedicatedRun(activeSession.value))
const unreadCount = computed(() => ordinaryConversation.value ? pendingReads.value.size : 0)
const unreadBoundary = ref<string>()
const opening = ref<'loading' | 'pending' | 'seeking' | 'blocked' | 'reading'>('loading')
const allowRead = computed(() => canReadReplies.value && !viewingPhysicalId.value && !loadingHistory.value
  && !searchOpen.value && opening.value === 'reading')
function isReplyAt(msg: ChatMsg, time: string) {
  return msg.role === 'assistant' && !msg.event && !msg.liveView && msg.timestamp === time
}
// Successful runs use the exact final message timestamp as usual. A failed
// run may have only a status card, with no assistant reply to observe.
const pendingFailure = computed(() => allowRead.value && runResult.value?.run.status === 'failed'
  ? unreadAutomationResult(activeSession.value) : undefined)
function replyReadTarget(msg: ChatMsg) {
  if (!allowRead.value || msg.role !== 'assistant' || msg.event || msg.liveView || !msg.timestamp) return
  const key = pendingReads.value.get(msg.timestamp)
  if (key) return { key, time: msg.timestamp }
}

interface ChatMsg {
  /** Presentation rows only. Never inserted into messages, history or search. */
  liveView?: 'draft' | 'stream' | 'preparing'
  requestId?: string
  realtime?: boolean
  delivery?: BubbleDelivery
  imageFailure?: ChatInputDelivery['imageFailure']
  role: string
  content: string
  responseContext?: ResponseContext
  commandReceipt?: CommandReceipt
  senderName?: string
  sessionSource?: SessionMessageSource
  assignment?: boolean
  reportStatus?: ReturnType<typeof memberReport>
  timestamp?: string
  event?: string
  toolName?: string
  toolCallId?: string
  toolCall?: { name: string; arguments: Record<string, unknown> }
  usage?: CostUsage & { promptTokens: number; completionTokens: number; totalTokens: number }
  media?: string[]
  attachmentBody?: ReturnType<typeof messageAttachments>
  options?: string[]
  /** Round-trippable reasoning (DeepSeek). */
  reasoningContent?: string
  /** Display-only reasoning narration (Copilot `reasoning_text`, OpenAI `reasoning`). */
  reasoningText?: string
  /** True for system events (subagent-complete, heartbeat, etc.) — rendered differently from user messages. */
  isSystemEvent?: boolean
  /** Parsed event metadata: type, source name, and all XML attributes from the <event .../> tag. */
  eventMeta?: ChatEventMeta
  /** View-local identity remains stable when older segments are prepended. */
  timelineKey?: string
  liveHistoryOverlay?: boolean
  /** True for compaction summary messages — the first message after a session compact. */
  isSummary?: boolean
  /** True when this bubble is a failed-request notice that can be retried. */
  isError?: boolean
}

const messages = ref<ChatMsg[]>([])
// Keep just the text projection while native storage is still opening. Do not
// read from displayMessages: it also includes pending inputs and generation.
const mobileHistory = mobileOffline && shallowRef<{ project: string; id: string; lines: ReturnType<typeof mobileLines> }>()
if (mobileOffline && mobileHistory) {
  watch([activeSessionId, mobileProject], () => { mobileHistory.value = undefined }, { flush: 'sync' })
  watch([mobileOffline.ready, mobileHistory, mobileTitle], ([ready, snapshot, title]) => {
    if (ready && snapshot && title && snapshot.project === mobileProject() && snapshot.id === activeSessionId.value) {
      mobileOffline.rememberChat(snapshot.project, snapshot.id, title, snapshot.lines)
      mobileHistory.value = undefined
    }
  })
}
const olderSegments = shallowRef<TimelineSegment<ChatMsg, unknown>[]>([])
let currentTimelinePhysicalId: string | undefined
let currentTimelinePrevious: string | null | undefined
let timelineKeySequence = 0
const oldestPhysicalId = computed(() => olderSegments.value[0]?.previousId ?? (olderSegments.value.length ? null : previousPhysicalId.value))
const timelinePrefixLength = computed(() => olderSegments.value.reduce((count, segment) => count + segment.messages.length, 0))
const timelineBoundaries = computed(() => timelineBoundaryPositions(olderSegments.value, previousPhysicalId.value))
const currentHistoryStart = ref(0)
const canLoadOlder = computed(() => !viewingPhysicalId.value && (currentHistoryStart.value > 0 || !!oldestPhysicalId.value)
  && timelineCanPrepend(olderSegments.value, messages.value.length))
function historyWindowQuery(from = currentHistoryStart.value): Record<string, string> {
  return currentTimelinePhysicalId ? { historyWindow: 'recent', historyPhysicalId: currentTimelinePhysicalId, historyFrom: String(from) }
    : { historyWindow: 'recent' }
}
// Untagged socket rows are deliberately identifiable as overlays during a
// concurrent page fetch. Give them presentation identity without mutating
// that transport distinction, then reuse it when the snapshot catches up.
const transientKeys = new WeakMap<ChatMsg, string>()
function timelineKey(msg: ChatMsg): string {
  if (msg.timelineKey) return msg.timelineKey
  if (!transientKeys.has(msg)) transientKeys.set(msg, `timeline-${++timelineKeySequence}`)
  return transientKeys.get(msg)!
}
function tagTimelineMessages(items: ChatMsg[]): ChatMsg[] {
  // Snapshots replace persisted rows as a unit. Avoid deep proxy tracking
  // across all projections, but keep in-flight admission/delivery mutable.
  return items.map(msg => {
    const tagged = { ...msg, timelineKey: timelineKey(msg) }
    return msg.delivery ? tagged : markRaw(tagged)
  })
}
function resetTimeline(): void {
  olderSegments.value = []
  currentTimelinePrevious = undefined
  currentTimelinePhysicalId = undefined
  currentHistoryStart.value = 0
  pinnedReadonlyHistory = false
}
function applyCurrentTimeline(items: ChatMsg[], previousId: string | null, physicalId?: string, start = 0): void {
  const prefixLength = olderSegments.value.reduce((count, segment) => count + segment.messages.length, 0)
  const current = messages.value.slice(prefixLength)
  // A changed previous ID identifies a closed physical segment, not its transition reason.
  if (!viewingPhysicalId.value) {
    // A partial segment must not masquerade as a complete archived segment,
    // otherwise older navigation would skip its unseen prefix after rollover.
    if (currentHistoryStart.value > 0 && currentTimelinePhysicalId !== physicalId) olderSegments.value = []
    else if (previousId && previousId !== currentTimelinePrevious) {
      olderSegments.value = retainTimelineRollover(olderSegments.value, tagTimelineMessages(current.filter(message => !message.delivery)), [], currentTimelinePrevious, previousId, currentTimelinePhysicalId ?? previousId)
    }
  }
  if (viewingPhysicalId.value) resetTimeline()
  const tagged = currentTimelinePhysicalId === physicalId
    ? reconcileTimelineKeys(items, current.map(msg => msg.timelineKey ? msg : { ...msg, timelineKey: timelineKey(msg) }))
    : items
  const expandedKeys = new Set([...expandedThinking].map(index => messages.value[index]?.timelineKey).filter(Boolean))
  messages.value = [...olderSegments.value.flatMap(segment => segment.messages), ...tagTimelineMessages(tagged)]
  expandedThinking.clear()
  messages.value.forEach((message, index) => { if (expandedKeys.has(message.timelineKey)) expandedThinking.add(index) })
  currentTimelinePrevious = previousId
  currentTimelinePhysicalId = physicalId
  currentHistoryStart.value = start
  if (opening.value === 'loading') opening.value = 'pending'
  // On reactivation the summary can already include a reply not yet in the
  // cached history. Retry its reveal when the live snapshot catches up.
  if (opening.value === 'blocked' && unreadBoundary.value
    && items.some(item => isReplyAt(item, unreadBoundary.value!))) opening.value = 'seeking'
  if (!historyBrowsing.value) pruneFollowingTimeline()
}
async function prependOlderSegment(mode: 'browse' | 'opening' = 'browse'): Promise<void> {
  if (!canLoadOlder.value || loadingHistory.value || historyRequest) return
  if (currentHistoryStart.value > 0) {
    browseHistory()
    const from = Math.max(0, currentHistoryStart.value - HISTORY_PREPEND_PAGE_SIZE)
    if (isDirectChat.value) await loadDirectChat(true, from)
    else await loadReadonlySession(true, from)
    return
  }
  const id = oldestPhysicalId.value
  if (!id || olderSegments.value.some(segment => segment.id === id)) return
  const controller = new AbortController()
  historyRequest = controller
  loadingHistory.value = true
  if (mode === 'browse') browseHistory()
  try {
    const res = await chatResources.readDocument(buildUrl(`/api/sessions/${encodeURIComponent(id)}`, { display: 'true' }), chatReadScope(), AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]), 'physical-history-v1')
    if (!res.ok) throw new Error(t('Could not load this historical segment. Refresh to retry.'))
    const data = await res.json()
    if (controller.signal.aborted) return
    const segment = { id, previousId: data.previousPhysicalId ?? null, messages: tagTimelineMessages(mergeCommandResults(collapseHistory(data.messages ?? []), data.commandResults)), decisions: [] }
    olderSegments.value = [segment, ...olderSegments.value]
    const expanded = [...expandedThinking]
    expandedThinking.clear()
    expanded.forEach(index => expandedThinking.add(index + segment.messages.length))
    messages.value = [...segment.messages, ...tagTimelineMessages(messages.value)]
    if (mode === 'opening') {
      scrollToBottom()
      return
    }
    composerError.value = ''
  } catch (cause) {
    if (!controller.signal.aborted) composerError.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    if (historyRequest === controller) { historyRequest = undefined; loadingHistory.value = false; resumeHistory() }
  }
}
function pruneFollowingTimeline(): void {
  const current = messages.value.slice(timelinePrefixLength.value)
  const retained = limitFollowingTimeline(olderSegments.value, current.length)
  if (retained === olderSegments.value) return
  olderSegments.value = retained
  messages.value = [...retained.flatMap(segment => segment.messages), ...current]
}
function returnToLatest(): void {
  if (unreadCount.value && canReadReplies.value && !viewingPhysicalId.value) {
    const latest = [...pendingReads.value].at(-1)
    if (latest) markReplyRead(latest[1], latest[0])
  }
  takeOverReading()
  // Supersede any unreported scroll correction from the preceding prepend.
  retainedHistoryScrollTop = messagesContainer.value?.scrollTop ?? 0
  historyScrollVersion++
  conversationSearch.value?.close()
  pruneFollowingTimeline()
  historyBrowsing.value = false
  historyLeftBottom = false
  if (viewingPhysicalId.value) void goBackToCurrentSegment()
  else scrollToBottom()
}

function presentMessage(msg: ChatMsg, index: number, rows: ChatMsg[]): ChatMsg & { attachmentBody: ReturnType<typeof messageAttachments> } {
  const assignment = teamAssignment(msg, coordinatorId.value)
  const content = assignment ?? msg.content
  const reportStatus = coordinatorId.value ? memberReport(rows, index, coordinatorId.value, sessionHeading.value?.teamReviews) : undefined
  const attachmentBody = assignment === undefined && msg.attachmentBody ? msg.attachmentBody : messageAttachments(content, msg.media, msg.role === 'assistant')
  return { ...msg, content, assignment: assignment !== undefined, reportStatus, attachmentBody }
}
const displayMessages = computed(() => messages.value.map((msg, index, rows) => ({
  ...presentMessage(msg, index, rows), timelineKey: timelineKey(msg),
})))

const inlineExecutions = computed(() => inlineExecutionMessages(
  displayMessages.value, activeChildren.value, activeSessionId.value, sessionStages.value, streaming.value,
))
const unlinkedExecutions = computed(() => {
  const linked = new Set([...inlineExecutions.value.entries.values()].map(execution => execution.sessionId))
  return ownedExecutions(activeChildren.value, activeSessionId.value).filter(execution => !linked.has(execution.sessionId))
})
const messageActions = computed(() => inlineMessageActions(displayMessages.value, allSessions.value))

const inputQuestions = computed(() => inlineInputQuestions(
  displayMessages.value, !viewingPhysicalId.value && sessionStage.value === 'waiting'
    && activeAsk.value?.sessionId === activeSessionId.value && isInputRequest(activeAsk.value) && !isInlineAskRequest(activeAsk.value) ? activeAsk.value : null,
))

const askRounds = computed(() => {
  const physicalByIndex = olderSegments.value.flatMap(segment => segment.messages.map(() => segment.id))
  const pending = activeAsk.value
  return inlineAskRounds(displayMessages.value, !viewingPhysicalId.value && sessionStage.value === 'waiting'
    && pending?.sessionId === activeSessionId.value && isInlineAskRequest(pending) ? pending : null,
  !viewingPhysicalId.value && inlineConfirmation.value?.request.sessionId === activeSessionId.value ? inlineConfirmation.value : null,
  index => physicalByIndex[index] ?? viewingPhysicalId.value ?? currentTimelinePhysicalId)
})
function isWaitingOnInline(id: string | undefined) {
  return !!id && inlineAsk.value?.id === id && (askRounds.value.unlinked.some(round => round.requestId === id && round.status === 'waiting-user')
    || [...askRounds.value.entries.values()].some(round => round.requestId === id && round.status === 'waiting-user'))
}
function canEditAskRound(round: AskRound) { return round.status === 'waiting-user' && inlineAsk.value?.id === round.requestId }
function followUpOptionsFor(index: number): readonly string[] | undefined {
  if (desktop.value || !canStartTurn.value) return
  return activeFollowUpOptions(displayMessages.value, index, {
    streaming: streaming.value,
    requestBusy: requestBusy.value,
    hasActiveAsk: !!activeAsk.value,
    viewingHistory: !!viewingPhysicalId.value,
    isExecution: isExecution.value,
  })
}
function chooseFollowUpOption(option: string): void {
  void sendMessage(option)
}
function handleFollowUpOptionDragStart(event: DragEvent, option: string): void {
  if (!canStartTurn.value) { event.preventDefault(); return }
  startFollowUpOptionDrag(event.dataTransfer, option)
}
function handleYieldRequest(value: AskRequest | null) {
  if (disposed) return
  activeAsk.value = value
}

const toolActivity = computed(() => groupToolActivity(displayMessages.value, new Set([
  ...inlineExecutions.value.excluded, ...messageActions.value.excluded, ...inputQuestions.value.excluded, ...askRounds.value.excluded,
]), new Set([...ioAfter.value.keys(), ...[...timelineBoundaries.value.keys()].map(index => index - 1)])))

// watch() evaluates askRounds during setup, so register it after the session and segment refs.
// Clear the confirmation bridge once the saved receipt appears or the segment rolls over.
watch(
  [() => askRounds.value.entries, () => messages.value.length, () => currentHistoryStart.value],
  () => {
    const confirmed = inlineConfirmation.value
    if (!confirmed) return
    const requestId = confirmed.request.id
    if ([...askRounds.value.entries.values()].some(entry => entry.receipt?.requestId === requestId)) {
      inlineConfirmation.value = null
      return
    }
    if (currentTimelinePhysicalId && confirmed.request.origin.physicalId !== currentTimelinePhysicalId) {
      inlineConfirmation.value = null
    }
  },
)

const imagePreview = shallowRef<ImagePreview>()
const attachmentContextKey = computed(() => inlineAsk.value ? JSON.stringify([fileContextKey.value, inlineDraftKey.value]) : fileContextKey.value)
watch(inputText, () => { void nextTick(autoResize) })
watch(() => inlineAsk.value?.id, (id, previous) => {
  inlineAttachmentUpload?.abort()
  inlineAttachmentUpload = undefined
  for (const draft of inlineDraft.value?.composers ?? []) revokeChatAttachmentPreviews(draft.attachments)
  inlineDraft.value = id && inlineAsk.value ? {
    requestId: id, answers: inlineAsk.value.questions.map(() => undefined),
    composers: inlineAsk.value.questions.map(() => ({ text: '', attachments: [] })),
  } : undefined
  if (id || previous) {
    composerError.value = ''
    attachmentDropTarget.value = false
    imageEditsBusy.value.clear()
    imagePreview.value = undefined
  }
}, { flush: 'sync' })
function openImagePreview(image: ImagePreview) {
  clearSelection()
  const attachment = pendingAttachments.value.find(item => item.previewUrl === image.src)
  imagePreview.value = attachment
    ? { ...image, attachmentKey: attachment.key, localFile: attachment.file }
    : image
}
function previewImageKeydown(event: KeyboardEvent) {
  const image = imagePreviewFromEvent(event)
  if (!image) return
  event.preventDefault()
  event.stopPropagation()
  openImagePreview(image)
}
watch([() => props.apiBase, () => props.projectId, () => props.sessionId, activeSessionId, viewingPhysicalId, paneActive, conversationDocumentVisible, diagnosisOpen, () => route.fullPath],
  () => { imagePreview.value = undefined })
watch(() => [...pendingAttachments.value.map(item => item.previewUrl), ...otioReferences.value.map(item => item.attachment?.previewUrl)], (urls, previous) => {
  const image = imagePreview.value
  if (image?.attachmentKey) {
    if (!pendingAttachments.value.some(item => item.key === image.attachmentKey)) imagePreview.value = undefined
  } else if (image && previous.includes(image.src) && !urls.includes(image.src)) imagePreview.value = undefined
})
const physicalIdStack = ref<string[]>([])
const { after: ioAfter, earlier: ioEarlier, error: ioError } = useIoConversation(
  () => paneActive.value && conversationDocumentVisible.value &&
    chatRouteActive.value && activeSessionId.value && !viewingPhysicalId.value
    ? { apiBase: props.apiBase, sessionId: activeSessionId.value, projectId: props.projectId, remote: remoteConversation.value }
    : undefined,
  () => displayMessages.value,
)

// Schedule presentation rows, not raw messages: a tool group anchored before a
// raw-message tail cut must still be present immediately when it is the latest row.
// All projections/search/rail keep the complete displayMessages and original idx.
const historyRows = computed(() => historyPresentationRows(displayMessages.value, {
  groups: toolActivity.value,
  entries: [inlineExecutions.value.entries, messageActions.value.entries,
    inputQuestions.value.entries, askRounds.value.entries],
  after: [ioAfter.value],
  boundaries: timelineBoundaries.value,
}))
function historyRowKey(row: { msg: ChatMsg; idx: number }): string {
  return row.msg.timelineKey ?? `${activeSessionId.value}:${viewingPhysicalId.value ?? ''}:${row.msg.responseContext?.responseId ?? row.idx}`
}
const toolDisclosures = new Map<string, ToolDisclosure>()
function toolDisclosure(key: string) {
  if (!toolDisclosures.has(key)) toolDisclosures.set(key, { expanded: new Set(), closedResults: new Set() })
  return toolDisclosures.get(key)
}
watch(activeSessionId, () => toolDisclosures.clear())
watch(historyRows, rows => {
  if (!toolDisclosures.size) return
  const retained = new Set(rows.map(historyRowKey))
  for (const key of toolDisclosures.keys()) if (!retained.has(key)) toolDisclosures.delete(key)
})
let historyScrollVersion = 0
let progressiveScrollTop: number | undefined
let scrollCommit = 0
onUpdated(() => { scrollCommit++ })
const followCommittedBottom = createCommitBottomScroll()
const progressiveActive = () => paneActive.value && conversationDocumentVisible.value
  && chatRouteActive.value
// Presentation-only tail. A stable row key lets Vue promote the existing bubble
// and activity disclosure in place without adding draft data to any projection.
const pendingGroup = computed(() => {
  if (viewingPhysicalId.value || !previewTools.value || previewText.value || previewSummary.value || streamContent.value || streamMedia.value.length) return -1
  const last = historyRows.value.at(-1)
  return last && toolActivity.value.get(last.idx)?.end === displayMessages.value.length && !ioAfter.value.has(last.idx) ? last.idx : -1
})
const allPresentationRows = computed(() => {
  // Don't reveal raw handoff instructions/JSON while resolving the link or
  // when it is unavailable. Preserve underlying indices for replay and paging.
  const rows = isDirectChat.value
    ? historyRows.value.filter(({ msg }) => !(msg.role === 'user' && msg.isSystemEvent
      && msg.eventMeta?.type === 'automation-result' && msg.eventMeta.source === 'automation'))
    : historyRows.value
  if (viewingPhysicalId.value) return rows
  const tail: typeof rows = []
  function append(liveView: ChatMsg['liveView'], timelineKey: string, text = '', paths: string[] = []) {
    tail.push({ idx: displayMessages.value.length + tail.length, msg: {
      role: 'assistant', content: text, liveView, timelineKey, attachmentBody: messageAttachments(text, paths, true),
      ...(liveView === 'stream' ? { timestamp: streamTimestamp.value } : {}),
    } })
  }
  if (streaming.value && (streamContent.value || streamMedia.value.length)) {
    append('stream', streamTimelineKey.value ?? liveKey('response', 'body'), streamContent.value, streamMedia.value)
  }
  const id = previewResponseId.value
  if (id && (previewText.value || previewSummary.value)) append('draft', liveKey(id, 'body'))
  if (id && previewTools.value && pendingGroup.value < 0) append('preparing', liveKey(id, 'tools'))
  return tail.length ? [...rows, ...tail] : rows
})
const {
  virtualizer, context: historyContext, shift, startMargin, keepMounted, resize: resizeHistory,
  reveal: revealHistoryRow, scroll: scrollWindow, navigating: navigatingHistory,
} = useProgressiveHistory({
  rows: allPresentationRows,
  key: historyRowKey,
  context: () => `${props.apiBase}:${activeSessionId.value}:${viewingPhysicalId.value ?? ''}`,
  active: progressiveActive,
  navigation: () => route.fullPath,
  following: () => !historyBrowsing.value && !searchOpen.value,
  container: () => messagesContainer.value,
  commit: commitHistoryPosition,
  onSelection: () => { browseHistory(); historyLeftBottom = true },
  onPendingScroll: acceptPendingScroll,
  onCompensation: top => { retainedHistoryScrollTop = progressiveScrollTop = top },
})
function historyIndexAtOffset(offset: number) {
  const handle = virtualizer.value
  return handle ? allPresentationRows.value[handle.findItemIndex(offset)]?.idx : undefined
}
function liveGroup(idx: number, msg: ChatMsg) {
  return msg.liveView === 'preparing' || idx === pendingGroup.value
}
// Keep the group open between consecutive calls, even while the next step is
// thinking. Only advertise running while the host is actually executing a call.
function latestActiveGroup(idx: number) {
  const batch = toolActivity.value.get(idx)
  return !viewingPhysicalId.value && streaming.value && !streamContent.value && !previewText.value &&
    batch?.end === displayMessages.value.length && batch.entries.some(entry => !entry.background)
}
function runningGroup(idx: number) {
  return latestActiveGroup(idx) && sessionStage.value === 'tool'
}
async function revealHistoryIndex(index: number, signal?: AbortSignal): Promise<boolean> {
  const row = historyRevealRow(index, allPresentationRows.value, toolActivity.value, new Map())
  if (row) {
    if (!await revealHistoryRow(historyRowKey(row), signal)) return false
    // A nested event needs a layout box before the history rail measures it.
    const group = messagesContainer.value?.querySelector<HTMLDetailsElement>(`details.tool-activity:has(.tool-entry[data-msg-idx="${index}"])`)
    if (group) group.open = true
    return true
  }
  // Unlinked cards live outside the window.
  return !signal?.aborted && progressiveActive() && !!messagesContainer.value?.querySelector(
    `[data-msg-idx="${index}"], [data-search-message-idx="${index}"]`,
  )
}

// ── Text selection state ──────────────────────────────────────────────────────
const selectionMenu = ref<InstanceType<typeof SelectionMenu>>()
const workbench = ref<InstanceType<typeof FileWorkbench>>()
const automationConversation = useAutomationConversation(() => activeSessionId.value, () => !!props.automationRun)
// Summary association is available before catalog/details fetches settle. For
// legacy run links, defer focus while resolving history, then require a matching
// run receipt (a route/query alone must not classify an ordinary conversation).
const hideRunFocus = computed(() => isDedicatedRun(activeSession.value)
  || !!automationConversation.value && (automationConversation.value.loading.value
    || automationConversation.value.run.value?.sessionId === activeSessionId.value))
const discussionProject = computed(() => props.projectId || liveProjectId(props.apiBase))
const replies = inject(AutomationRepliesKey, undefined)
const discussionRun = computed(() => {
  if (!replies || props.inspection || props.embedded || viewingPhysicalId.value) return
  if (isDirectChat.value) return activeSession.value?.automationReplyTo
  const id = activeSessionId.value
  if (!/^cron:[\w.-]{1,128}$/.test(id)) return
  const source = activeSession.value?.automation?.config?.source
  if (source && source !== 'cron') return
  if (activeSession.value?.automation?.attentionAt) return id
  // Only probe the opened, non-live receipt. Older runs need not be in the
  // bounded navigation summary. Never insert them into the sidebar inventory.
  const selected = automationConversation.value?.run.value
  if (!loadingHistory.value && !requestBusy.value && activeSession.value?.executionStatus !== 'running'
    && !(selected?.sessionId === id && selected.status === 'running')) return id
})
const replyState = computed(() => discussionRun.value ? replies?.state?.(discussionProject.value, discussionRun.value) : undefined)
const historicalPublication = computed(() => {
  if (activeSession.value?.automation?.attentionAt || discussionRun.value !== activeSessionId.value) return
  const publication = replyState.value?.publication
  const job = activeSession.value?.automation?.jobId
  if (publication && (!job || job === publication.jobId)) return publication
})
const runResult = computed(() => {
  const session = activeSession.value
  const ref = session?.automation
  const historical = historicalPublication.value
  const publishedAt = ref?.attentionAt ?? historical?.publishedAt
  const timedOut = ref?.attentionFailure === 'timeout' || historical?.timedOut
  const status = timedOut ? 'failed' : historical?.status ?? session?.executionStatus
  // Published runs can be opened before their page of history loads, or after
  // a one-shot job has disappeared. Use the settled run, not the newest job.
  const receipt = historical ?? ref
  const run = publishedAt && receipt && (status === 'completed' || status === 'failed')
    ? { id: receipt.runId, sessionId: activeSessionId.value, startedAt: receipt.startedAt, status }
    : automationConversation.value?.run.value
  // Never promote a pre-failure progress message to a final reply.
  const failure = publishedAt && status === 'failed'
  const result = automationResult(run, activeSessionId.value, failure ? [] : displayMessages.value, !!viewingPhysicalId.value,
    loadingHistory.value || !!composerError.value, timelinePrefixLength.value)
  if (result && failure) return { ...result, timestamp: publishedAt, summary: timedOut ? t('Timed out') : result.summary }
  return result
})
const replyEditor = ref<InstanceType<typeof AutomationReply>>()
const navigateDiscussion = useDiscussionNavigation(() => canReplaceSidebarTab(true))
const publishedRun = computed(() => {
  const source = activeSession.value?.automation
  return !!discussionRun.value && !!runResult.value && (!!historicalPublication.value
    || source?.contextMode === 'fresh' && source.config?.source === 'cron' && !!source.attentionAt)
})
function checkDiscussion() {
  if (discussionRun.value) return replies?.load?.(discussionProject.value, discussionRun.value, activeSessionId.value)
}
watch([discussionRun, activeSessionId, discussionProject, paneActive, () => props.apiBase,
  () => activeSession.value?.automation?.attentionAt], () => {
  if (paneActive.value) void checkDiscussion()
}, { immediate: true })
const discussion = computed(() => {
  if (!replies || props.inspection || props.embedded || viewingPhysicalId.value || loadingHistory.value) return
  if (replyState.value?.lookup === 'failed') return
  const link = replyState.value?.link ?? replies.find?.(discussionProject.value, activeSessionId.value)
  if (link?.projectId !== discussionProject.value) return
  if (publishedRun.value && link.runSessionId === activeSessionId.value) return link
  if (isDirectChat.value && link.sessionId === activeSessionId.value) return link
})
// A lookup or admission can finish after this pane has been reused or hidden.
const discussionOwner = computed(() => ({ base: props.apiBase, id: activeSessionId.value,
  visible: paneActive.value, focused: conversationFocused.value, physical: viewingPhysicalId.value }))
async function openDiscussion(link: ResultDiscussion, original = false) {
  const owner = discussionOwner.value
  const current = replies?.load ? await checkDiscussion() : link
  if (!current || current.sessionId !== link.sessionId || (original && current.sourceMissing)
    || disposed || owner !== discussionOwner.value || !owner.visible) return
  await navigateDiscussion(current, original)
}
const replySent = computed(() => {
  const owner = discussionOwner.value
  return async (link: ResultDiscussion) => {
    if (disposed || owner !== discussionOwner.value || !owner.visible || !owner.focused
      || link.projectId !== discussionProject.value || link.runSessionId !== owner.id) return
    // Admission can precede the summary invalidation. Navigate immediately,
    // then refresh through a lease that survives replacement of the run tab.
    const lease = projectLiveState.acquireProject(owner.base, link.projectId)
    try {
      await navigateDiscussion(link)
      await lease.refresh()
    } finally { lease.release() }
  }
})
const conversationTitle = computed(() => dedicatedRunTitle(activeSession.value) || activeSessionName.value)
watch(() => [props.automationRun, props.visible] as const, ([run, visible]) => {
  if (run && visible) {
    void nextTick(() => workbench.value?.showConversation())
    if (viewingPhysicalId.value) void loadCurrentSession()
  }
}, { immediate: true })

function buildUrl(path: string, params?: Record<string, string>): string {
  const url = apiUrl(props.apiBase, path)
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value)
    }
  }
  return url.toString()
}

function sourceForEvent(meta: ChatEventMeta): SidebarSession | undefined {
  const sourceId = eventSourceSession(meta)
  return sourceId === undefined ? undefined : sessionsById.value.get(sourceId)
}

function setThinkingExpanded(idx: number, open: boolean): void {
  if (open) expandedThinking.add(idx)
  else expandedThinking.delete(idx)
}

// ── History collapsing (from raw ChatMessage[] to ChatMsg[]) ─────────────────

/** Strip `<sender ... />` and `<event ... />` XML metadata tags from text. */
const META_TAG_RE = /^<(?:sender|event)\s[^>]*\/>\s*/

function rawTextContent(msg: RawMessage, stripMeta = false): string {
  let text: string
  if (typeof msg.content === 'string') {
    text = msg.content
  } else if (Array.isArray(msg.content)) {
    text = msg.content
      .filter((p) => p.type === 'text')
      .map((p) => p.text ?? '')
      .join('')
  } else {
    text = ''
  }
  if (stripMeta) text = text.replace(META_TAG_RE, '')
  return text
}

function rawMediaContent(msg: RawMessage): string[] {
  if (!Array.isArray(msg.content)) return []
  return msg.content.flatMap(part =>
    part.type === 'image_url' && typeof part.image_url?.url === 'string' && part.image_url.url
      ? [part.image_url.url]
      : [])
}

function collapseHistory(raw: RawMessage[]): ChatMsg[] {
  const out: ChatMsg[] = []
  const senderNames = groupSenderNames(raw, isDirectChat.value)
  let i = 0

  while (i < raw.length) {
    const msg = raw[i]

    if (msg.role === 'system') { i++; continue }

    if (msg.role === 'user') {
      if (isLegacyVideoEvent(msg) || isQQDeliveryEvent(msg) || isSessionLocalSnapshot(msg)) { i++; continue }
      const ev = parseChatEvent(msg)
      const content = rawTextContent(msg, true)
      const media = rawMediaContent(msg)
      if (isCompactionSummary(msg)) {
        out.push({ role: 'user', content, isSummary: true })
      } else if (ev) {
        out.push({
          role: 'user',
          ...ev,
          isSystemEvent: true,
        })
      } else {
        const entry: ChatMsg = { role: 'user', content, senderName: senderNames[i], timestamp: typeof msg.timestamp === 'string' ? msg.timestamp : undefined,
          realtime: msg.realtime === true, requestId: webInputRequestId(msg.content), ...parseSessionMessage(msg) }
        if (media.length > 0) entry.media = media
        out.push(entry)
      }
      i++
      continue
    }

    if (msg.role === 'assistant') {
      while (i < raw.length && (raw[i].role === 'assistant' || raw[i].role === 'tool')) {
        const cur = raw[i]

        if (cur.role === 'assistant') {
          const rawText = rawTextContent(cur)
          const rawMedia = rawMediaContent(cur)
          if (rawText) {
            const attachmentBody = messageAttachments(rawText, rawMedia, true)
            const { text, paths: media, options } = attachmentBody
            const entry: ChatMsg = { role: 'assistant', content: text, attachmentBody, timestamp: cur.timestamp,
              realtime: cur.realtime === true, responseContext: parseResponseContext(cur.responseContext) }
            if (cur.usage) entry.usage = cur.usage
            if (media.length) entry.media = media
            if (options?.length) entry.options = options
            if (cur.reasoning_content) entry.reasoningContent = cur.reasoning_content
            if (cur.reasoning_text) entry.reasoningText = cur.reasoning_text
            out.push(entry)
          } else if (rawMedia.length > 0) {
            const entry: ChatMsg = { role: 'assistant', content: '', timestamp: cur.timestamp, media: rawMedia,
              realtime: cur.realtime === true, responseContext: parseResponseContext(cur.responseContext) }
            if (cur.usage) entry.usage = cur.usage
            if (cur.reasoning_content) entry.reasoningContent = cur.reasoning_content
            if (cur.reasoning_text) entry.reasoningText = cur.reasoning_text
            out.push(entry)
          } else if (cur.reasoning_content || cur.reasoning_text || cur.usage) {
            out.push({ role: 'assistant', content: '', timestamp: cur.timestamp,
              reasoningContent: cur.reasoning_content || undefined, reasoningText: cur.reasoning_text || undefined, usage: cur.usage })
          }
          if (cur.tool_calls?.length) {
            // Look ahead to collect tool results keyed by tool_call_id
            const toolResults: Array<{ content: string; name?: string; toolCallId?: string; timestamp?: string; media: string[] }> = []
            let peek = i + 1
            while (peek < raw.length && raw[peek].role === 'tool') {
              const toolMsg = raw[peek]
              toolResults.push({
                content: rawTextContent(toolMsg),
                name: toolMsg.name,
                toolCallId: toolMsg.tool_call_id,
                timestamp: toolMsg.timestamp,
                media: toolImages(toolMsg.content),
              })
              peek++
            }
            const resultById = new Map<string, typeof toolResults[number]>()
            const consumedResults = new Set<typeof toolResults[number]>()
            for (const tr of toolResults) {
              if (tr.toolCallId) resultById.set(tr.toolCallId, tr)
            }

            // Emit interleaved tool_call → tool_result pairs
            for (let j = 0; j < cur.tool_calls.length; j++) {
              const tc = cur.tool_calls[j]
              let parsedArgs: Record<string, unknown> = {}
              try { parsedArgs = JSON.parse(tc.function.arguments) } catch { /* use empty */ }
              out.push({
                role: 'assistant',
                content: `${tc.function.name}(${tc.function.arguments})`,
                event: 'tool_call',
                timestamp: cur.timestamp,
                toolName: tc.function.name,
                toolCallId: tc.id,
                toolCall: { name: tc.function.name, arguments: parsedArgs },
              })
              const result = resultById.size ? resultById.get(tc.id) : toolResults[j]
              if (result) {
                consumedResults.add(result)
                const entry: ChatMsg = {
                  role: 'assistant',
                  content: result.content,
                  media: result.media,
                  event: 'tool_result',
                  toolName: result.name,
                  toolCallId: tc.id,
                  timestamp: result.timestamp,
                }
                out.push(entry)
              }
            }
            for (const result of toolResults) {
              if (!consumedResults.has(result)) out.push({
                role: 'assistant', event: 'tool_result', content: result.content,
                media: result.media,
                toolName: result.name, toolCallId: result.toolCallId, timestamp: result.timestamp,
              })
            }

            // Skip past consumed tool messages
            i = peek
            continue
          }
        } else if (cur.role === 'tool') {
          const result = rawTextContent(cur)
          const media = toolImages(cur.content)
          if (result || media.length) {
            out.push({
              role: 'assistant',
              content: result,
              event: 'tool_result',
              toolName: cur.name,
              toolCallId: cur.tool_call_id,
              timestamp: cur.timestamp,
              media,
            })
          }
        }

        i++
      }
      continue
    }

    i++
  }

  return out
}

// ── Session list ──────────────────────────────────────────────────────────────

const workRevision = ref(0)
async function loadSessionList(): Promise<void> {
  await projectLease?.refresh()
}

// Folder identity comes from the scoped session summary, never a workdir display path.
// Drop the previous Project's metadata before a new summary arrives (IDs may repeat).
watch(() => [props.apiBase, props.projectId] as const, () => {
  allSessions.value = []
  unpersistedDrafts.value.clear()
  allocatedDraftId.value = ''
}, { flush: 'sync' })

watch(() => [props.apiBase, props.projectId, paneActive.value] as const, ([base, projectId, active], _previous, onCleanup) => {
  if (!active) return
  const lease = projectLease = projectLiveState.acquireProject(base, projectId ?? liveProjectId(base))
  let observedRequest: typeof currentRequest.value
  let observedActive = false
  let observedSessionId = ''
  const stopRead = watch(() => lease.activity.state.readRevision, () => {
    observedRequest = currentRequest.value
    observedActive = observedRequest?.state.phase === 'active' || streaming.value
    observedSessionId = activeSessionId.value
  }, { flush: 'sync' })
  const stopSessions = watch(() => lease.sessions.state.revision, () => {
    workRevision.value++
    const sessions = lease.sessions.state.value
    if (!sessions) return
    if (!props.managed) homeCache.setSessions(base, sessions)
    const selected = sessions.find(session => session.sessionId === activeSessionId.value)
    // A published run can simply age out of the bounded navigation summary.
    if (activeSession.value && !selected && !(discussionRun.value && activeSession.value.automation?.attentionAt)) {
      composerError.value = t('This conversation or execution is no longer available. Close it and refresh the conversation list.')
    }
    if (selected) {
      selectedMode.value = selected.mode
      allocatedDraftId.value = ''
    }
    const discoveredDraft = selected && unpersistedDrafts.value.has(selected.sessionId)
    if (unpersistedDrafts.value.size) for (const session of sessions) unpersistedDrafts.value.delete(session.sessionId)
    allSessions.value = withCallActivity(sessions, sessionStages.value)
    if (discoveredDraft) resumeHistory()
  }, { immediate: true, flush: 'sync' })
  const stopActivity = watch(() => lease.activity.state.revision, () => {
    if (lease.activity.state.value) applySessionActivity(lease.activity.state.value, observedRequest, observedActive, observedSessionId)
  }, { immediate: true, flush: 'sync' })
  const stopErrors = watch(() => [lease.sessions.state.loading, lease.sessions.state.error, lease.activity.state.error] as const,
    ([loading, summaryError, activityError]) => {
      sessionsLoading.value = loading
      sessionsError.value = summaryError
      stageError.value = activityError
    }, { immediate: true })
  onCleanup(() => {
    stopRead(); stopSessions(); stopActivity(); stopErrors()
    lease.release()
    if (projectLease === lease) projectLease = undefined
  })
}, { immediate: true })

function toggleCollapse(sessionId: string): void {
  if (collapsedSessions.has(sessionId)) {
    collapsedSessions.delete(sessionId)
  } else {
    collapsedSessions.add(sessionId)
  }
}

const executionLocationSelector = ref<InstanceType<typeof ExecutionLocationSelector>>()
const composerOptions = ref<InstanceType<typeof ComposerPopover>>()
async function chooseRemoteExecution() {
  if (mobileLayout.value) { await composerOptions.value?.show(); await nextTick() }
  await executionLocationSelector.value?.openRemote()
}

function createNewWebChat(folder?: FolderRecord, syncRoute = true, openRemotePicker = false): void {
  resetConversation()
  otioReferenceDraft.remove(scratchComposerKey.value)
  gltfReferenceDraft.remove(scratchComposerKey.value)
  draftFolder.value = folder
  draft.value = createFolderChatDraft(foldersClient, folder)
  activeSessionId.value = ''
  restoreDraftSettings()
  mobileSidebarOpen.value = false
  if (!props.embedded && syncRoute) {
    emit('primary-change', '')
    if (props.managed) emit('navigate', '')
    else void router.replace({ name: 'chat', params: { projectId: props.projectId } })
  }
  void nextTick(async () => {
    workbench.value?.showConversation()
    await nextTick()
    autoResize()
    if (props.visible && (props.keyboardActive && conversationFocused.value)) {
      if (openRemotePicker) await chooseRemoteExecution()
      else chatInput.value?.focus({ preventScroll: true })
    }
  })
}

function selectExecutionLocation(target: ExecutionLocation | undefined): void {
  if (preparingSend.value || activeSessionId.value) return
  const targetRemote = target?.kind === 'node' || target?.kind === 'folder' && target.folder.kind === 'remote'
  const targetNodeId = target?.kind === 'node' ? target.node.nodeId : target?.kind === 'folder' && target.folder.kind === 'remote' ? target.folder.workdir.nodeId : undefined
  const sameMachineTarget = targetRemote
    ? installation.value.mode === 'child' && !!targetNodeId && targetNodeId === installation.value.localNodeId
    : installation.value.mode === 'main'
  const switchingMachine = (targetRemote !== remoteConversation.value) || (targetRemote && targetNodeId !== conversationNodeId.value)
  if ((targetRemote && pendingAttachments.value.some(item => !isRemoteChatMedia(item.file))) || (contextItems.value.length && (!sameMachineTarget || switchingMachine))) {
    composerError.value = t('Remove unsupported attachments and file or folder context before selecting a remote workspace. Files are not transferred between devices.')
    return
  }
  try {
    const next = createExecutionLocationDraft(props.apiBase, props.projectId || liveProjectId(props.apiBase), foldersClient, target)
    draft.value = next
    draftFolder.value = next.folder
    composerError.value = ''
  } catch (cause) {
    composerError.value = cause instanceof Error ? cause.message : t('Could not select this execution location. Refresh and retry.')
  }
}

function clearPendingAttachments(): void {
  messageQuality.value = 'original'
  revokeChatAttachmentPreviews(messageAttachmentsDraft.value)
  messageAttachmentsDraft.value = []
  imageEditsBusy.value.clear()
  attachmentDropTarget.value = false
  if (attachmentInput.value) attachmentInput.value.value = ''
}

function handleImageBusy(update: ImageContextBusy): void {
  if (update.contextKey !== attachmentContextKey.value || disposed) return
  if (update.busy) imageEditsBusy.value.add(update.sourceKey)
  else imageEditsBusy.value.delete(update.sourceKey)
}

function handleDraftImageContext(update: ImageContextUpdate): void {
  const image = imagePreview.value
  if (disposed || update.contextKey !== attachmentContextKey.value || !image?.localFile
    || image.attachmentKey !== update.sourceKey) return
  if (!canQuoteSelection.value || !canAttachFiles.value || submissionBusy.value) return
  try {
    pendingAttachments.value = replaceDraftImageAttachment(pendingAttachments.value, update.sourceKey, update.file ?? image.localFile)
  } catch (cause) {
    composerError.value = cause instanceof Error ? cause.message : t('Could not attach the marked image. Try again.')
  }
}

function handleImageContext(update: ImageContextUpdate): void {
  if (update.contextKey !== fileContextKey.value || disposed || inlineAsk.value) return
  if (update.file && (!canQuoteSelection.value || !canAttachFiles.value)) {
    composerError.value = t('This conversation cannot receive an image right now. Retry after the current message finishes.')
    return
  }
  try {
    if (update.file && !update.source && !update.bytesOnly) throw new Error(t('The image source is unavailable. Reopen the image before attaching it.'))
    pendingAttachments.value = updateImageAttachment(pendingAttachments.value, update.sourceKey, update.file, { source: update.source })
  } catch (cause) {
    composerError.value = cause instanceof Error ? cause.message : t('Could not attach the marked image. Try again.')
  }
}

function isAttachmentDrop(data: DataTransfer | null): boolean {
  return hasFollowUpOptionDrag(data) || hasFileReference(data) || hasImageReference(data) || !!data && Array.from(data.types).includes('Files')
}

function handleAttachmentDragOver(event: DragEvent): void {
  if (!isAttachmentDrop(event.dataTransfer)) return
  event.preventDefault()
  const isOption = hasFollowUpOptionDrag(event.dataTransfer)
  const allowed = isOption
    ? canQuoteSelection.value && !(inlineAsk.value && inlineTarget.value < 0)
    : canQuoteSelection.value && canAttachFiles.value
  if (event.dataTransfer) event.dataTransfer.dropEffect = allowed ? 'copy' : 'none'
  attachmentDropTarget.value = allowed
}

function handleAttachmentDragLeave(event: DragEvent): void {
  if (event.currentTarget instanceof Node && event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
  attachmentDropTarget.value = false
}

function handleAttachmentDrop(event: DragEvent): void {
  if (!isAttachmentDrop(event.dataTransfer)) return
  event.preventDefault()
  event.stopPropagation()
  attachmentDropTarget.value = false
  if (hasFollowUpOptionDrag(event.dataTransfer)) {
    const option = readFollowUpOptionDrag(event.dataTransfer)
    const input = chatInput.value
    if (!option || !canQuoteSelection.value || !input || input.disabled || input.readOnly) return
    const next = insertFollowUpOptionText(inputText.value, option)
    inputText.value = next.text
    composerError.value = ''
    void nextTick(() => {
      input.focus({ preventScroll: true })
      input.setSelectionRange(next.caret, next.caret)
      updateComposerSelection()
      autoResize()
    })
    return
  }
  if (!canQuoteSelection.value || !canAttachFiles.value) {
    composerError.value = remoteConversation.value
      ? t('Local attachments are not transferred to remote workspaces.')
      : t('This conversation cannot receive file attachments right now.')
    return
  }
  try {
    if (hasFileReference(event.dataTransfer)) {
      if (inlineAsk.value) throw new Error(t('Use Add file to attach a file to your answer.'))
      if (remoteConversation.value) throw new Error(t('File and folder context is unavailable in remote conversations. Attach an image, audio or video instead.'))
      const reference = readFileReference(event.dataTransfer)
      if (!reference || reference.apiBase !== props.apiBase) throw new Error(t('Drag a file from this project’s file tree again.'))
      contextItems.value = addChatContext(contextItems.value, reference.kind, [reference.path])
      composerError.value = ''
      chatInput.value?.focus({ preventScroll: true })
      return
    }
    const reference = readImageReference(event.dataTransfer)
    if (reference) {
      pendingAttachments.value = updateImageAttachment(pendingAttachments.value, reference.sourceKey, reference.file, { source: reference.source })
    } else {
      const files = droppedChatFiles(event.dataTransfer)
      if (!files.length) throw new Error(t('No files were found in this drop. Drop files or use Add file.'))
      const getPathForFile = window.shadowDesktop?.chatContext?.getPathForFile
      const localContextPaths: string[] = []
      const uploadFiles: File[] = []
      for (const file of files) {
        const localPath = !inlineAsk.value && isSameMachineAsExecution.value && !isImageAttachment(file) && !isAudioVideoAttachment(file)
          ? getPathForFile?.(file)
          : undefined
        if (localPath) localContextPaths.push(localPath)
        else uploadFiles.push(file)
      }
      if (remoteConversation.value && uploadFiles.length) assertRemoteChatMedia(uploadFiles)
      if (localContextPaths.length) contextItems.value = addChatContext(contextItems.value, 'file', localContextPaths)
      if (uploadFiles.length) pendingAttachments.value = appendChatAttachments(pendingAttachments.value, uploadFiles)
    }
    composerError.value = ''
  } catch (cause) {
    composerError.value = cause instanceof Error ? cause.message : t('Could not attach the files. Drop them again.')
  }
}

async function insertImageReference(attachment: PendingChatAttachment): Promise<void> {
  const inserted = insertAttachmentReference(inputText.value, imageAttachmentReference(attachment), composerSelection.start, composerSelection.end)
  inputText.value = inserted.text
  await nextTick()
  chatInput.value?.focus({ preventScroll: true })
  chatInput.value?.setSelectionRange(inserted.cursor, inserted.cursor)
  updateComposerSelection()
}

function removePendingAttachment(key: string): void {
  const attachment = pendingAttachments.value.find(item => item.key === key)
  if (!attachment) return
  if (attachment.kind === 'image') inputText.value = inputText.value.replaceAll(imageAttachmentReference(attachment), '')
  revokeChatAttachmentPreviews([attachment])
  pendingAttachments.value = pendingAttachments.value.filter(item => item.key !== key)
}

let pickerDraftKey: string | undefined
function openAttachmentPicker(mode: MediaPicker = 'files'): void {
  composerError.value = ''
  if (!canAttachFiles.value || !attachmentInput.value) {
    composerError.value = t('File attachments are unavailable.')
    return
  }
  closeAttachmentPicker()
  pickerDraftKey = inlineDraftKey.value
  finishAttachmentPicker = mobileSession?.beginFilePicker()
  configurePicker(attachmentInput.value, mode, remoteConversation.value ? remoteChatAccept : '')
  try { attachmentInput.value.click() }
  catch (cause) { closeAttachmentPicker(); throw cause }
}

function handleAttachmentInput(event: Event): void {
  closeAttachmentPicker()
  const input = event.target
  if (!(input instanceof HTMLInputElement)) return
  const files = Array.from(input.files ?? [])
  if (files.length === 0) return
  if (pickerDraftKey !== inlineDraftKey.value) { input.value = ''; return }
  input.value = ''
  attachPickedFiles(files)
}

function attachPickedFiles(files: File[]) {
  if (!canAttachFiles.value) {
    composerError.value = composerPopoverTitle.value
    return
  }
  try {
    if (remoteConversation.value) assertRemoteChatMedia(files)
    pendingAttachments.value = appendChatAttachments(pendingAttachments.value, files)
    composerError.value = ''
  } catch (cause) {
    composerError.value = cause instanceof Error ? cause.message : t('Could not attach the files. Drop them again.')
  }
  chatInput.value?.focus({ preventScroll: true })
}

async function handleComposerPaste(event: ClipboardEvent): Promise<void> {
  if (desktop.value || canReplyToMember.value) return // ReferenceComposer handles plain text only.
  if (!canQuoteSelection.value) { event.preventDefault(); return }
  const generation = sessionSelectionGeneration
  const pasteDraftKey = inlineDraftKey.value
  let readingNative = false
  try {
    const text = event.clipboardData?.getData('text/plain')
    const native = window.shadowDesktop?.clipboardFiles
    let files: File[]
    try { files = namePastedChatImages(clipboardChatFiles(event.clipboardData)) }
    catch (error) {
      if (!native || text) throw error
      files = []
    }
    if (!files.length && canAttachFiles.value && !remoteConversation.value) {
      const pastedText = longPastedTextFile(text)
      if (pastedText) {
        pendingAttachments.value = appendChatAttachments(pendingAttachments.value, [pastedText])
        event.preventDefault()
        composerError.value = ''
        return
      }
    }
    if (!files.length && (text || !native || pastingFiles.value)) return
    // Keep native text paste/undo when the clipboard also contains plain text.
    if (!text) event.preventDefault()
    if (!canAttachFiles.value) {
      composerError.value = remoteConversation.value
        ? t('Local file attachments are not transferred to the selected remote workspace.')
        : t('This conversation cannot receive file attachments right now.')
      return
    }
    if (!files.length && native) {
      readingNative = true
      pastingFiles.value = true
      const copied = await native.readFiles()
      if (generation !== sessionSelectionGeneration || pasteDraftKey !== inlineDraftKey.value || !canAttachFiles.value || !canQuoteSelection.value) return
      files = nativeClipboardChatFiles(copied)
    }
    if (remoteConversation.value) assertRemoteChatMedia(files)
    pendingAttachments.value = appendChatAttachments(pendingAttachments.value, files)
    composerError.value = ''
  } catch (cause) {
    if (!event.clipboardData?.getData('text/plain')) event.preventDefault()
    if (generation === sessionSelectionGeneration) {
      composerError.value = cause instanceof Error ? cause.message : t('Could not paste the files. Copy readable files (not folders), up to 100 files and 100 MiB, and try again or use Add file.')
      console.warn('[chat] Clipboard attachment read failed', cause)
    }
  } finally {
    if (readingNative && generation === sessionSelectionGeneration) pastingFiles.value = false
  }
}

async function pickContext(kind: ChatContextItem['kind']): Promise<void> {
  const picker = window.shadowDesktop?.chatContext
  if (!canPickContext.value || !picker) {
    composerError.value = t('File and folder context requires the local Main desktop app.')
    return
  }
  if (pickingContext.value) return
  const generation = sessionSelectionGeneration
  pickingContext.value = true
  composerError.value = ''
  try {
    const paths = kind === 'file' ? await picker.selectFiles() : await picker.selectFolders()
    if (generation !== sessionSelectionGeneration) return
    contextItems.value = addChatContext(contextItems.value, kind, paths)
  } catch (error) {
    if (generation === sessionSelectionGeneration) composerError.value = error instanceof Error ? error.message : t('Could not select context. Try again.')
  } finally {
    if (generation === sessionSelectionGeneration) {
      pickingContext.value = false
      chatInput.value?.focus({ preventScroll: true })
    }
  }
}

function deleteSession(sessionId: string): void {
  if (deletion.value) return
  deletion.value = { apiBase: props.apiBase, sessionId, name: sessionsById.value.get(sessionId)?.label || sessionId }
}
async function sessionsDeleted(ids: string[]): Promise<void> {
  deletion.value = undefined
  const activeDeleted = ids.includes(activeSessionId.value)
  for (const id of ids) {
    const key = composerDraftKey(props.apiBase, props.projectId ?? '', id)
    if ('remove' in composerDraft) composerDraft.remove(key)
    if (!props.managed) mobileDirectory?.forget(mobileProject(), id)
    otioReferenceDraft.remove(key)
    gltfReferenceDraft.remove(key)
  }
  for (const id of ids) emit('deleted', id)
  if (activeDeleted) createNewWebChat()
  await loadSessionList()
}

function resetConversation(): void {
  disableDesktop()
  allocatedDraftId.value = ''
  opening.value = 'loading'
  unreadBoundary.value = undefined
  attemptedWindows.clear()
  deletion.value = undefined
  activeAsk.value = null
  inlineConfirmation.value = null
  modelOverride.value = undefined
  currentWorkdir.value = undefined
  sessionSelectionGeneration++
  settingsRequest?.abort()
  settingsRequest = undefined
  savingSettings.value = false
  settingsError.value = ''
  settingsOverride.value = undefined
  pendingDraftSettings.value = undefined
  diagnosisOpen.value = diagnosisNavigation.requested.value === true
  leaveSubmission()
  sendRequest = undefined
  draftRequest.value = undefined
  historyRequest?.abort()
  historyRequest = undefined
  loadingHistory.value = false
  preparingSend.value = false
  submittingMessage.value = false
  pickingContext.value = false
  pastingFiles.value = false
  streaming.value = false
  streamPhase.value = undefined
  clearPendingAttachments()
  contextItems.value = []
  composerError.value = ''
  clearSelection()
  disconnectEventStream()
  messages.value = []
  historyBrowsing.value = false
  historyLeftBottom = false
  resetStreamPresentation()
  streamingToolCallData.value = null
  resetTimeline()
  previousPhysicalId.value = null
  viewingPhysicalId.value = null
  physicalIdStack.value = []
  expandedThinking.clear()
}

function focusConversation(): void {
  const target = chatInput.value?.getClientRects().length ? chatInput.value : paneRoot.value?.querySelector<HTMLElement>('.document-tabs [aria-selected="true"]')
  target?.focus({ preventScroll: true })
}
function appendInputReference(item: LabeledInputReference): AttachReferenceResult {
  if (item.reference.projectId !== (props.projectId || liveProjectId(props.apiBase)) || !canQuoteSelection.value || !composerVisible.value || isExecution.value) return 'unavailable'
  const result = referenceDraft.append(item)
  if (result === 'added' || result === 'duplicate') void nextTick(focusConversation)
  return result
}
function appendDraftText(text: string) {
  inputText.value = inputText.value ? `${inputText.value}\n\n${text}` : text
}
async function appendDraft(text: string) {
  if (!canStartTurn.value) return
  appendDraftText(text)
  await nextTick()
  focusConversation()
}
function appendFollowUp(sessionId: string, text: string): boolean {
  // Selected props can lag a route change; never queue an insert for a later render.
  const input = chatInput.value
  if (!sessionId || !text.trim() || disposed || !mounted || !props.managed || props.embedded
    || !props.selectedOwner || !paneActive.value || !conversationFocused.value || !composerVisible.value
    || route.name !== 'chat' || route.params.projectId !== props.projectId || route.params.sessionId !== sessionId || route.query.automation
    || props.sessionId !== sessionId || activeSessionId.value !== sessionId || activeSession.value?.sessionId !== sessionId
    || !ordinaryConversation.value || activeSession.value.automation || !sessionReadable.value || !canQuoteSelection.value
    || loadingHistory.value || composerError.value || sessionsError.value || stageError.value || diagnosisOpen.value
    || inlineAsk.value || sessionStage.value === 'waiting' || awaitingCall.value || composerComposing.value
    || !input?.getClientRects().length || input.disabled || input.readOnly || composerDraft.error.value) return false

  // A cached pane must not replace a newer draft written in another window.
  if (mobileOffline && (!mobileOffline.ready.value || !mobileTitle())) return false
  try {
    const saved = mobileOffline ? mobileOffline.draft(mobileProject(), sessionId) : window.localStorage.getItem(composerKey.value)
    if ((saved ?? '') !== inputText.value) return false
  } catch { return false }

  const generation = sessionSelectionGeneration
  const path = route.fullPath
  appendDraftText(text)
  void nextTick(() => {
    if (!disposed && generation === sessionSelectionGeneration && path === route.fullPath && props.selectedOwner
      && paneActive.value && conversationFocused.value && composerVisible.value && chatInput.value === input) focusConversation()
  })
  return true
}
// The persisted composer key alone is not a lease: returning to the same
// session or replacing a scratch draft must not revive an old marked frame.
const otioDraftKey = ref(createUuid())
watch([composerKey, () => props.projectId, () => activeSessionId.value ? undefined : draft.value],
  () => { otioDraftKey.value = createUuid() }, { flush: 'sync' })
const otioDraft = createOtioDraftBridge(apiBase => {
  if (apiBase !== props.apiBase || disposed || !paneActive.value || !chatRouteActive.value
    || !canQuoteSelection.value || loadingHistory.value
    || (sessionStage.value === 'waiting' && activeAsk.value?.sessionId === activeSessionId.value)
    || answeringQuestion.value || awaitingCall.value || composerComposing.value || props.inspection
    || remoteConversation.value || (activeSessionId.value && !activeSession.value)
    || (editorGroups && !editorGroups.side(`${editorOwner}:`))) return null
  return {
    key: otioDraftKey.value,
    label: activeSessionId.value ? conversationTitle.value : t('New conversation'),
    canAttachFiles: canAttachFiles.value,
  }
}, reference => {
  const key = otioDraftKey.value
  otioReferenceDraft.append(reference)
  workbench.value?.showConversation()
  void nextTick(() => {
    if (!disposed && paneActive.value && key === otioDraftKey.value && conversationFocused.value && composerVisible.value) focusConversation()
  })
})
provide(OtioDraftKey, otioDraft)
if (editorGroups && editorOwner) {
  const unregister = registerOtioDraft(editorGroups, `${editorOwner}:`, (sessionId, source) =>
    sessionId === activeSessionId.value && (!source || !sessionId || currentWorkdir.value?.kind === 'local') ? otioDraft : undefined)
  onUnmounted(unregister)
}
const gltfDraftKey = ref(createUuid())
watch([composerKey, paneActive, fileContextKey, () => activeSessionId.value ? undefined : draft.value],
  () => { gltfDraftKey.value = createUuid() }, { flush: 'sync' })
const gltfDraft = createGltfReferenceDraftBridge(source => {
  if (source.apiBase !== props.apiBase || source.projectId !== (props.projectId || liveProjectId(props.apiBase))
    || disposed || !paneActive.value || !chatRouteActive.value || !canQuoteSelection.value || loadingHistory.value
    || answeringQuestion.value || awaitingCall.value || composerComposing.value || props.inspection
    || (sessionStage.value === 'waiting' && activeAsk.value?.sessionId === activeSessionId.value)
    || (activeSessionId.value && !activeSession.value)
    || (editorGroups && !editorGroups.side(`${editorOwner}:`))) return null
  return {
    key: gltfDraftKey.value,
    label: activeSessionId.value ? conversationTitle.value : t('New conversation'),
    sessionId: activeSessionId.value || null,
  }
}, references => {
  if (!gltfReferenceDraft.append(references)) return false
  const key = gltfDraftKey.value
  workbench.value?.showConversation()
  void nextTick(() => {
    if (!disposed && paneActive.value && key === gltfDraftKey.value && conversationFocused.value && composerVisible.value) focusConversation()
  })
  return true
})
provide(GltfReferenceDraftKey, gltfDraft)
if (editorGroups && editorOwner) {
  const unregister = registerGltfReferenceDraft(editorGroups, `${editorOwner}:`, sessionId =>
    sessionId === activeSessionId.value ? gltfDraft : undefined)
  onUnmounted(unregister)
}
async function openProjectWork(key: string) {
  const id = props.projectId || liveProjectId(props.apiBase)
  const source = route.fullPath
  try {
    const target = activeSessionId.value
    if (source !== route.fullPath || !paneActive.value) return
    await router.push({ name: 'chat', params: { projectId: id, sessionId: target }, query: { work: key } })
  } catch (cause) {
    if (source !== route.fullPath || !paneActive.value) return
    composerError.value = cause instanceof Error ? cause.message : t('Could not open Project work. Retry from the Project entry.')
  }
}
function isReusableEmptyDraft(): boolean {
  return !activeSessionId.value
    && !props.takeOtioReference
    && !requestBusy.value
    && !submissionBusy.value
    && !composerError.value
    && !inputText.value.trim()
    && pendingAttachments.value.length === 0
    && otioReferences.value.length === 0
    && gltfReferences.value.length === 0
    && contextItems.value.length === 0
    && inputReferences.value.length === 0
    && !pastingFiles.value
    && !pickingContext.value
    && !savingSettings.value
    && imageEditsBusy.value.size === 0
}
function hasInFlightRequest(): boolean {
  return requestBusy.value || submissionBusy.value || streaming.value
}
function hasLiveWork(): boolean {
  return hasInFlightRequest()
    || !!activeAsk.value || activeSubagents.value.length > 0
    || !!activeSession.value?.hasBackgroundTasks
    || !!inputText.value.trim()
    || pendingAttachments.value.length > 0
    || otioReferences.value.length > 0
    || gltfReferences.value.length > 0
    || contextItems.value.length > 0
    || inputReferences.value.length > 0
    || pastingFiles.value || pickingContext.value || savingSettings.value || imageEditsBusy.value.size > 0
}
// Sidebar replacement is deliberately stricter than the composer busy indicator:
// only a known idle/inactive, loaded and empty conversation — or an empty
// unsent draft — may lose its tab.
function canReplaceSidebarTab(forDiscussion = false): boolean {
  if (replyEditor.value?.protectedDraft()) return false
  if (!activeSessionId.value) return isReusableEmptyDraft()
  const activity = projectLease?.activity.state
  const activityKnown = !!activity?.value && !activity.loading && !activity.error
  // A published one-shot never becomes an idle chat after settlement.
  const settledRun = forDiscussion && publishedRun.value && (!!historicalPublication.value
    || sessionStage.value === 'completed' || sessionStage.value === 'failed')
  return canReplaceIdleConversation(settledRun ? 'inactive' : sessionStage.value, !activityKnown || (!activeSession.value && !settledRun)
    || loadingHistory.value || sessionsLoading.value || !!sessionsError.value || !!composerError.value
    || requestBusy.value
    || submissionBusy.value || !!activeAsk.value || activeSubagents.value.length > 0
    || !!activeSession.value?.hasBackgroundTasks || !!inputText.value || pendingAttachments.value.length > 0 || otioReferences.value.length > 0 || gltfReferences.value.length > 0
    || contextItems.value.length > 0 || inputReferences.value.length > 0 || pastingFiles.value
    || pickingContext.value || savingSettings.value || imageEditsBusy.value.size > 0, activityKnown)
}
/** Transfer once into the selected empty composer. From this point the normal
 * send path owns uploads, first-session allocation, retry and unsent recovery. */
function submitFirstMessage({ text, files, folderId, settings, copilotBackground, quality }: import('../compose-first.ts').FirstMessage): boolean {
  if (copilotBackground && (copilotBackground.projectId !== (props.projectId || liveProjectId(props.apiBase))
    || copilotBackground.folderId !== folderId || copilotBackground.nodeId !== draftRemote.value?.nodeId
    || copilotBackground.workdirId !== draftRemote.value?.workdirId || text.trimStart().startsWith('/'))) return false
  if (disposed || !props.managed || !props.selectedOwner || !paneActive.value || props.embedded || props.inspection
    || props.sessionId || !isReusableEmptyDraft() || draft.value.folder?.id !== folderId
    || (draftRemote.value && !folderId) || answeringQuestion.value || awaitingAskSnapshot.value || isExecution.value
    || modelSelection?.loading.value || modelSelection?.error.value
    || (!text.trim() && !files.length) || (files.length && !canAttachFiles.value)) return false
  // A choice made before picking a Project may target a different default
  // model here. Leave the global draft intact instead of sending a substitute.
  const model = settings.model || inheritedModel.value
  if (settings.model || settings.thinking || settings.reasoningEffort) {
    const options = effortOptionsForModel(modelSelection?.effortsForModel?.(model), inheritedReasoning.value)
    if (!options.some(option => option.value === currentEffort(settings))) {
      throw new Error(t('The saved effort is not offered for this model. Select an available level or Default.'))
    }
  }
  const notice = readinessForModel(model)
  if (providerBlocksSubmission(notice, false, false)) throw new Error(notice)
  if (remoteConversation.value) assertRemoteChatMedia(files)
  const attachments = appendChatAttachments([], files)
  // A reused blank tab may have unrelated saved settings. Take only choices
  // from this global draft, without changing the Project's stored defaults.
  const overrides = Object.fromEntries(Object.entries(settings).filter(([, value]) => value != null))
  pendingDraftSettings.value = settingsOverride.value = Object.keys(overrides).length ? overrides : undefined
  modelOverride.value = settings.model || ''
  inputText.value = text
  pendingAttachments.value = attachments
  messageQuality.value = quality ?? 'original'
  void sendMessage(undefined, { composeFirst: true, copilotBackground })
  return true
}

defineExpose({ submitFirstMessage, canReplaceSidebarTab, isReusableEmptyDraft, hasLiveWork, hasInFlightRequest, restoreSession, focusConversation, requestSession, activeSessionId, allSessions, appendDraft, appendFollowUp, appendInputReference, quoteSelection, handleImageContext, handleImageBusy })

// ── History ───────────────────────────────────────────────────────────────────

async function loadCurrentSession(signal?: AbortSignal): Promise<void> {
  if (!activeSessionId.value || signal?.aborted) return
  if (isDirectChat.value) {
    await loadDirectChat(false, undefined, signal)
  } else {
    await loadReadonlySession(false, undefined, signal)
  }
}

async function loadDirectChat(background = false, from?: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || !sessionReadable.value) return
  historyRequest?.abort()
  const controller = new AbortController()
  const abort = () => controller.abort()
  signal?.addEventListener('abort', abort, { once: true })
  historyRequest = controller
  const chatId = activeSessionId.value.replace('web:', '')
  const sessionId = activeSessionId.value
  const historyProject = mobileOffline && mobileProject()
  const physicalIdBefore = currentTimelinePhysicalId
  if (from !== undefined) olderDirectRead = controller
  directRefreshPending = false
  if (!background || from !== undefined) loadingHistory.value = true
  try {
    connectEventStream(chatId, true)
    await historySnapshot?.getPromise()
    if (controller.signal.aborted) return
    await refreshSocketHistory(controller.signal, from)
    if (controller.signal.aborted) return
    const socketSnapshot = takeSocketHistory(from)
    const initial = socketSnapshot && canUseConversationHistory(socketSnapshot.chat, currentTimelinePhysicalId, currentHistoryStart.value, from)
      ? socketSnapshot : undefined
    if (!initial && from === undefined && conversationStart.value?.phase !== 'socket') {
      conversationStart.value = { apiBase: props.apiBase, sessionId, phase: 'http' }
    }
    const res = initial ? { ok: true, status: 200, data: initial.chat }
      : await chatResources.readDirect(buildUrl('/api/chat/session', { chatId, ...historyWindowQuery(from) }), chatReadScope(), controller.signal)
    if (controller.signal.aborted) return
    if (historyProject && (res.status === 401 || res.status === 403 || res.status === 404)) {
      mobileDirectory?.forget(historyProject, sessionId)
      if (mobileHistory) mobileHistory.value = undefined
    }
    if (res.status === 404 && activeSessionId.value === sessionId) {
      disconnectEventStream()
      // Stale routes/resources (including deletion from another pane) are not
      // empty persisted conversations. Release their Work/status reads too.
      if (!props.embedded) {
        emit('deleted', sessionId)
        createNewWebChat()
      } else {
        composerError.value = t('This child conversation is unavailable. Close it and refresh the conversation list.')
      }
      return
    }
    if (!res.ok) throw new Error(t('Could not load conversation. Refresh to retry.'))
    // Read scheduling after history so a saved row cannot race ahead of
    // its pending state. Overlapping rows reconcile by request ID.
    // A wider history window does not invalidate the socket's independent
    // delivery projection, but a disconnected subscription cannot vouch for it.
    const liveDelivery = livePool.client(props.apiBase).canOpenConversation?.() === true ? socketInputDelivery : undefined
    const delivery = socketSnapshot?.inputDelivery ?? liveDelivery ?? await fetch(buildUrl(`/api/sessions/${encodeURIComponent(sessionId)}/input-delivery`), {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]),
    }).then(async response => {
      const entries: unknown = response.ok ? await response.json() : undefined
      return Array.isArray(entries) && entries.every(isChatInputDelivery) ? entries : undefined
    }).catch(() => undefined)
    if (controller.signal.aborted) return
    // Snapshot transport is already parsed; presentation parsers retain their
    // existing field validation independently of the snapshot envelope checks.
    const data = res.data as {
      history?: RawMessage[]; commandResults?: unknown; decisionRecords?: unknown
      previousPhysicalId?: string | null; currentPhysicalId?: string
      historyStart?: number
    }
    if (controller.signal.aborted) return
    const pending = delivery?.map(({ status, ...entry }): ChatMsg => ({ role: 'user', ...entry, delivery: status }))
    const previous = viewingPhysicalId.value ? [] : messages.value.slice(timelinePrefixLength.value)
    const persisted = collapseHistory(data.history ?? [])
    if (mobileHistory && historyProject && historyProject === mobileProject() && activeSessionId.value === sessionId
      && !props.embedded && !props.inspection && from === undefined && data.history) {
      mobileHistory.value = { project: historyProject, id: sessionId,
        lines: mobileLines(persisted, delivery && new Set(delivery.map(row => row.requestId))) }
    }
    if (!props.embedded && activeSessionId.value === sessionId) attentionHistory(props.apiBase, props.projectId || liveProjectId(props.apiBase), sessionId, persisted)
    let history = mergeCommandResults(persisted, data.commandResults)
    if (physicalIdBefore && data.currentPhysicalId === physicalIdBefore) {
      // An older-page read must not discard live rows delivered after the
      // server built its snapshot. Retain only stable IDs absent from history.
      history = mergeLiveHistoryAppend(history, previous.filter(message => !message.delivery
        && (from !== undefined && !message.timelineKey || streaming.value && message.liveHistoryOverlay))
        .map(message => ({ ...message, liveHistoryOverlay: true })))
    }
    const previousDelivery = new Set(previous.filter(message => message.delivery).map(message => message.requestId))
    const timeline = mergeInputDelivery<ChatMsg>(history.map((message): ChatMsg => {
      if (delivery !== undefined || !('requestId' in message) || !message.requestId || previousDelivery.has(message.requestId)) return message
      return { ...message, delivery: 'unconfirmed' }
    }), pending, previous)
    applyCurrentTimeline(timeline, data.previousPhysicalId ?? null, data.currentPhysicalId, data.historyStart)
    if (!sendRequest && !streaming.value) {
      streaming.value = false
      resetStreamPresentation()
      streamPhase.value = undefined
      streamingToolCallData.value = null
    }
    previousPhysicalId.value = data.previousPhysicalId ?? null
    viewingPhysicalId.value = null
    physicalIdStack.value = []
  } catch (error) {
    if (!controller.signal.aborted) composerError.value = error instanceof Error ? error.message : t('Could not load conversation. Refresh to retry.')
  } finally {
    signal?.removeEventListener('abort', abort)
    if (olderDirectRead === controller) olderDirectRead = undefined
    if (historyRequest === controller) {
      historyRequest = undefined
      loadingHistory.value = false
      historySettled.value++
      scrollToBottom()
      resumeHistory()
    }
  }
}

async function loadReadonlySession(background = false, from?: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || readonlyHistoryBlocked === 'removed' || background && readonlyHistoryBlocked) return
  // An explicit reopen is a new authorization attempt, unlike a live event.
  readonlyHistoryBlocked = undefined
  historyRequest?.abort()
  const controller = new AbortController()
  const abort = () => controller.abort()
  signal?.addEventListener('abort', abort, { once: true })
  historyRequest = controller
  const sessionId = activeSessionId.value

  const chatId = sessionId.startsWith('web:') ? sessionId.slice(4) : sessionId
  if (!background || from !== undefined) loadingHistory.value = true
  lastReadonlyRefresh = Date.now()
  try {
    if (!background && from === undefined) {
      connectEventStream(chatId, true, sessionId)
      await historySnapshot?.getPromise()
      if (controller.signal.aborted || readonlyHistoryBlocked) return
    }
    await refreshSocketHistory(controller.signal, from, background && (pinnedReadonlyHistory || readonlyHistoryDirty))
    if (controller.signal.aborted || readonlyHistoryBlocked) return
    const socketSnapshot = takeSocketHistory(from)
    const initial = socketSnapshot && canUseConversationHistory(socketSnapshot.chat, currentTimelinePhysicalId, currentHistoryStart.value, from)
      ? socketSnapshot : undefined
    if (!initial && from === undefined && conversationStart.value?.phase !== 'socket') {
      conversationStart.value = { apiBase: props.apiBase, sessionId, phase: 'http' }
    }
    // Consume at dispatch, not completion. Events during a read coalesce into
    // one follow-up; an older page or queued ACK cannot consume a newer event.
    const refresh = !initial && from === undefined
    if (refresh) readonlyHistoryDirty = false
    const replacing = refresh ? generationFeed.committing() : initial?.replacing
    const histRes = initial ? undefined : await chatResources.readReadonly(buildUrl(`/api/sessions/${encodeURIComponent(sessionId)}`, { shallow: 'true', ...historyWindowQuery(from) }), chatReadScope(), AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]))
    if (controller.signal.aborted || readonlyHistoryBlocked || sessionId !== activeSessionId.value) return
    if (histRes && !histRes.ok) {
      if (histRes.status === 401 || histRes.status === 403) blockReadonlyHistory('denied')
      throw new Error(t('Could not update this conversation. Reopen it to retry.'))
    }
    const histData = initial ? { ...initial.chat, messages: initial.chat.history } : await histRes!.json()
    if (controller.signal.aborted || readonlyHistoryBlocked || sessionId !== activeSessionId.value) return
    const rawMessages: RawMessage[] = histData.messages ?? []
    const keepPin = pinnedReadonlyHistory && currentTimelinePhysicalId === histData.currentPhysicalId
    applyCurrentTimeline(mergeCommandResults(collapseHistory(rawMessages), histData.commandResults), histData.previousPhysicalId ?? null, histData.currentPhysicalId, histData.historyStart)
    if (replacing && generationFeed.committing() === replacing) generationFeed.clear()
    pinnedReadonlyHistory = keepPin || preferPinnedReadonlyHistory({
      currentPhysicalId: histData.currentPhysicalId, historyStart: histData.historyStart, history: rawMessages,
    })
    previousPhysicalId.value = histData.previousPhysicalId ?? null
    if (!background) {
      viewingPhysicalId.value = null
      physicalIdStack.value = []
    }
    composerError.value = ''
  } catch (cause) {
    if (!controller.signal.aborted) composerError.value = cause instanceof Error ? cause.message : t('Could not update this conversation. Reopen it to retry.')
  } finally {
    signal?.removeEventListener('abort', abort)
    if (historyRequest === controller) {
      historyRequest = undefined
      loadingHistory.value = false
      historySettled.value++
      scrollToBottom()
      drainSocketHistory()
    }
  }
}

// ── Segment navigation ───────────────────────────────────────────────────────

async function selectHistorySegment(id: string | null, newer: (string | null)[]): Promise<void> {
  if (loadingHistory.value) return
  if (!id) { await loadCurrentSession(); return }
  await loadHistoricalSegment(id, 'next')
  if (viewingPhysicalId.value === id) physicalIdStack.value = newer.map(value => value ?? '')
}

async function viewPreviousSegment(): Promise<void> {
  if (loadingHistory.value) return
  takeOverReading()
  if (!viewingPhysicalId.value && canLoadOlder.value) await prependOlderSegment()
  else if (viewingPhysicalId.value && previousPhysicalId.value) await loadHistoricalSegment(previousPhysicalId.value, 'previous')
  else automationConversation.value?.previous()
}

async function viewNextSegment(): Promise<void> {
  if (loadingHistory.value) return
  if (!viewingPhysicalId.value) { automationConversation.value?.next(); return }
  const next = physicalIdStack.value.at(-1)
  if (!next) { await loadCurrentSession(); return }
  await loadHistoricalSegment(next, 'next')
}

async function loadHistoricalSegment(physId: string, direction: 'previous' | 'next'): Promise<void> {
  historyRequest?.abort()
  const controller = new AbortController()
  historyRequest = controller
  loadingHistory.value = true
  try {
    const res = await chatResources.readDocument(buildUrl(`/api/sessions/${encodeURIComponent(physId)}`, { display: 'true' }), chatReadScope(), controller.signal, 'physical-history-v1')
    if (!res.ok) throw new Error(t('Could not load this historical segment. Refresh to retry.'))
    const data = await res.json()
    if (controller.signal.aborted) return
    const rawMessages: RawMessage[] = data.messages ?? []
    const nextMessages = mergeCommandResults(collapseHistory(rawMessages), data.commandResults)
    if (direction === 'previous') physicalIdStack.value.push(viewingPhysicalId.value ?? '')
    else physicalIdStack.value.pop()
    resetTimeline()
    messages.value = tagTimelineMessages(nextMessages)
    viewingPhysicalId.value = physId
    previousPhysicalId.value = data.previousPhysicalId ?? null
    composerError.value = ''
  } catch (cause) {
    if (!controller.signal.aborted) composerError.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    if (historyRequest === controller) {
      historyRequest = undefined
      loadingHistory.value = false
      scrollToBottom()
    }
  }
}

async function goBackToCurrentSegment(): Promise<void> {
  if (loadingHistory.value) return
  if (automationConversation.value?.historical.value) { automationConversation.value.current(); return }
  await loadCurrentSession()
}

const conversationSearch = ref<InstanceType<typeof ConversationSearch>>()
const actionsOpen = ref(false), actionsTrigger = ref<HTMLButtonElement>(), runningActionsCount = ref(0)
let actionsReturnFocus: HTMLElement | undefined
let runningActionsTimer: ReturnType<typeof setTimeout> | undefined
let runningActionsController: AbortController | undefined
function clearRunningActionsPoll() {
  clearTimeout(runningActionsTimer)
  runningActionsTimer = undefined
  runningActionsController?.abort()
  runningActionsController = undefined
}
async function pollRunningActionsCount() {
  clearTimeout(runningActionsTimer)
  runningActionsTimer = undefined
  const pid = props.projectId || liveProjectId(props.apiBase)
  if (!paneActive.value || !pid || actionsOpen.value) return
  runningActionsController?.abort()
  const current = new AbortController()
  runningActionsController = current
  try {
    const runs = await createQuickActionsClient(props.apiBase, pid).runs(current.signal)
    if (current.signal.aborted) return
    runningActionsCount.value = runs.filter(actionRunning).length
  } catch { /* silent background check */ }
  finally {
    if (runningActionsController === current) runningActionsController = undefined
    if (!current.signal.aborted && paneActive.value && !actionsOpen.value && runningActionsCount.value > 0) {
      runningActionsTimer = setTimeout(() => { void pollRunningActionsCount() }, 3000)
    }
  }
}
function onQuickActionRunsChanged(event: Event) {
  const detail = (event as CustomEvent<{ projectId?: string; runningCount?: number }>).detail
  const pid = props.projectId || liveProjectId(props.apiBase)
  if (detail && detail.projectId === pid && typeof detail.runningCount === 'number') {
    runningActionsCount.value = detail.runningCount
    if (!actionsOpen.value && detail.runningCount > 0 && !runningActionsTimer) {
      runningActionsTimer = setTimeout(() => { void pollRunningActionsCount() }, 3000)
    }
  }
}
window.addEventListener('shadow:quick-action-runs-changed', onQuickActionRunsChanged)
watch(() => [paneActive.value, props.projectId || liveProjectId(props.apiBase), actionsOpen.value], ([active, pid, open]) => {
  clearRunningActionsPoll()
  if (!active || !pid) { runningActionsCount.value = 0; return }
  if (!open) void pollRunningActionsCount()
}, { immediate: true })
onUnmounted(() => {
  clearRunningActionsPoll()
  window.removeEventListener('shadow:quick-action-runs-changed', onQuickActionRunsChanged)
})
function closeActions(restore = false) { actionsOpen.value = false; if (restore) nextTick(() => { const target = actionsReturnFocus?.isConnected ? actionsReturnFocus : actionsTrigger.value; target?.focus({ preventScroll: true }) }) }
function toggleActions() {
  if (actionsOpen.value) { closeActions(true); return }
  actionsReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined
  conversationSearch.value?.close(); actionsOpen.value = true
}
watch(() => [fileContextKey.value, paneActive.value, conversationDocumentVisible.value, diagnosisOpen.value], () => closeActions())
interface SearchSegment {
  id: string | null
  previousId: string | null
  physicalId?: string
  messages: ChatMsg[]
  decisions: unknown[]
}
const searchMessages = new WeakMap<ConversationSearchEntry, ChatMsg>()
let searchSegments: SearchSegment[] = []
let searchTarget: { match: ConversationSearchMatch; query: string; timelineKey?: string } | undefined
let searchObserver: MutationObserver | undefined
let searchFrame: number | undefined
function clearSearchHighlights() {
  searchTarget = undefined
  setConversationHighlights(paneId)
}
function searchVisibilityChanged(value: boolean) {
  if (value) closeActions()
  searchOpen.value = value
  clearSearchHighlights()
  if (!value) searchSegments = []
}
function searchEntries(segment: SearchSegment): ConversationSearchEntry[] {
  const displayed = segment.messages.map(presentMessage)
  const executions = inlineExecutionMessages(displayed, activeChildren.value, activeSessionId.value, sessionStages.value, false)
  const actions = inlineMessageActions(displayed, allSessions.value)
  return displayed.flatMap((msg, messageIndex) => {
    if (msg.event === 'tool_call' || msg.event === 'tool_result') return []
    const background = backgroundProcess(msg)
    if (background) {
      // ToolPayload displays literal process output, not rendered Markdown.
      const entry = { segmentId: segment.id, messageIndex, blocks: [background.attrs.title, msg.content].filter(Boolean) }
      searchMessages.set(entry, segment.messages[messageIndex]!)
      return [entry]
    }
    const content = executions.entries.has(messageIndex) ? executions.entries.get(messageIndex)!.output ?? ''
      : actions.entries.get(messageIndex)?.content ?? msg.attachmentBody.text
    const document = new DOMParser().parseFromString(renderMarkdown([msg.reasoningContent || msg.reasoningText, content].filter(Boolean).join('\n\n')), 'text/html')
    const entry = { segmentId: segment.id, messageIndex, blocks: searchTextBlocks(document.body).map(block => block.text) }
    searchMessages.set(entry, segment.messages[messageIndex]!)
    return [entry]
  })
}
const currentSearchEntries = computed(() => {
  if (!searchOpen.value || viewingPhysicalId.value || currentHistoryStart.value > 0) return undefined
  return searchEntries({ id: null, previousId: previousPhysicalId.value, messages: messages.value.slice(timelinePrefixLength.value), decisions: [] })
})
const liveSearchEntries = computed(() => {
  const entries = currentSearchEntries.value
  if (!entries) return undefined
  return streaming.value && streamContent.value
    ? [...entries, { segmentId: null, messageIndex: messages.value.length - timelinePrefixLength.value, blocks: [streamContent.value] }] : entries
})
async function loadSearchEntries(signal: AbortSignal): Promise<ConversationSearchEntry[]> {
  const history = await loadConversationSearchHistory(props.apiBase, activeSessionId.value, signal)
  signal.throwIfAborted()
  const segments = history.map(segment => {
    if (!segment.data.messages.every(isSearchHistoryMessage)) throw new Error(t('Invalid messages in conversation search history. Reopen the conversation and retry.'))
    return {
      id: segment.id, previousId: segment.previousId,
      physicalId: typeof segment.data.currentPhysicalId === 'string' ? segment.data.currentPhysicalId : undefined,
      messages: mergeCommandResults(collapseHistory(segment.data.messages), segment.data.commandResults),
      decisions: [],
    }
  })
  if (!viewingPhysicalId.value && !loadingHistory.value && currentHistoryStart.value === 0) {
    const current = segments.at(-1)!
    current.messages = messages.value.slice(timelinePrefixLength.value)
    current.decisions = []
  }
  searchSegments = segments
  return segments.flatMap(searchEntries)
}

async function revealSearchMatch(match: ConversationSearchMatch, query: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  takeOverReading()
  browseHistory()
  const segment = searchSegments.find(item => item.id === match.entry.segmentId)
  if (!segment) throw new Error(t('This search result is no longer available. Retry search.'))
  // Returning from an archived segment loads a new projection of the same
  // physical history. Its ephemeral timeline keys do not survive the reload.
  const reloadCurrent = segment.id === null && (!!viewingPhysicalId.value || !currentTimelinePhysicalId)
  if (segment.id === null) {
    if (reloadCurrent) await loadCurrentSession(signal)
    signal.throwIfAborted()
    if (currentHistoryStart.value > 0) {
      if (isDirectChat.value) await loadDirectChat(true, 0, signal)
      else await loadReadonlySession(true, 0, signal)
    }
    signal.throwIfAborted()
    if (viewingPhysicalId.value || currentHistoryStart.value > 0 || (segment.physicalId && segment.physicalId !== currentTimelinePhysicalId)) {
      throw new Error(t('This message changed while searching. Retry search.'))
    }
  } else if (viewingPhysicalId.value !== segment.id) {
    historyRequest?.abort()
    historyRequest = undefined
    loadingHistory.value = false
    resetTimeline()
    messages.value = tagTimelineMessages(segment.messages)
    viewingPhysicalId.value = segment.id
    previousPhysicalId.value = segment.previousId
    const newer = searchSegments.slice(searchSegments.indexOf(segment) + 1)
    physicalIdStack.value = newer.reverse().map(item => item.id ?? '')
  }
  await nextTick()
  signal.throwIfAborted()
  const prefix = match.entry.segmentId === null ? timelinePrefixLength.value : 0
  let renderedIndex = match.entry.messageIndex + prefix
  const target = searchMessages.get(match.entry)
  if (target) {
    const same = (message?: ChatMsg) => message && (target.timelineKey && !reloadCurrent ? message.timelineKey === target.timelineKey
      : message.role === target.role && message.content === target.content && message.timestamp === target.timestamp
        && message.event === target.event && message.requestId === target.requestId && message.toolCallId === target.toolCallId
        && message.responseContext?.responseId === target.responseContext?.responseId)
    if (!same(messages.value[renderedIndex])) {
      const candidates = messages.value.flatMap((message, index) => index >= prefix && same(message) ? [index] : [])
      if (candidates.length !== 1) throw new Error(t('This message changed while searching. Retry search.'))
      renderedIndex = candidates[0]!
    }
  }
  if (!await revealHistoryIndex(renderedIndex, signal)) {
    signal.throwIfAborted()
    throw new Error(t('This message changed while searching. Retry search.'))
  }
  signal.throwIfAborted()
  const processNode = messagesContainer.value?.querySelector<HTMLElement>(`.tool-entry[data-msg-idx="${renderedIndex}"]`)
  const wrapper = processNode?.closest<HTMLElement>('[data-search-message-idx]')
    ?? messagesContainer.value?.querySelector<HTMLElement>(`[data-search-message-idx="${renderedIndex}"]`)
  if (processNode) {
    for (let parent: HTMLElement | null = processNode; parent && parent !== messagesContainer.value; parent = parent.parentElement) {
      if (parent instanceof HTMLDetailsElement) parent.open = true
    }
  }
  if (!wrapper) throw new Error(t('This message changed while searching. Retry search.'))
  for (let parent = wrapper.parentElement; parent && parent !== messagesContainer.value; parent = parent.parentElement) {
    if (parent instanceof HTMLDetailsElement) parent.open = true
  }
  for (const details of (processNode ?? wrapper).querySelectorAll('details')) details.open = true
  for (const card of wrapper.querySelectorAll('.message-preview-card')) card.dispatchEvent(new Event('message-card-expand'))
  // Lazy disclosure bodies mount after the native toggle event, not on the same Vue tick.
  await new Promise<void>(resolve => setTimeout(resolve, 0))
  await nextTick()
  signal.throwIfAborted()
  const blocks = visibleSearchBlocks(processNode ?? wrapper)
  const expected = match.entry.blocks[match.blockIndex]
  const block = blocks[match.blockIndex]?.text === expected ? blocks[match.blockIndex] : blocks.find(item => item.text === expected)
  const range = block && searchRange(block, match.start, match.end)
  if (!range || !range.getClientRects().length) throw new Error(t('The matching message text is not visible. Expand the message or retry search.'))
  clearSearchHighlights()
  paintSearchHighlights(query, range)
  searchTarget = { match, query, timelineKey: messages.value[renderedIndex]?.timelineKey }
  const container = messagesContainer.value!
  const output = range.startContainer.parentElement?.closest<HTMLElement>('.background-output')
  if (output) output.scrollTop += range.getBoundingClientRect().top - output.getBoundingClientRect().top - output.clientHeight / 2
  const rect = range.getBoundingClientRect()
  const bounds = container.getBoundingClientRect()
  const available = container.clientHeight - dockHeight.value
  commitHistoryPosition(container.scrollTop + rect.top - bounds.top - Math.max(16, (available - rect.height) / 2))
  scrollWindow()
  const scroller = range.startContainer.parentElement?.closest<HTMLElement>('pre, table')
  if (scroller) scroller.scrollLeft += rect.left - scroller.getBoundingClientRect().left - 16
}
function visibleSearchBlocks(root: HTMLElement) {
  return Array.from(root.querySelectorAll<HTMLElement>('.prose, .chat-content, .background-command, .background-output'))
    .filter(element => !element.parentElement?.closest('.prose, .chat-content'))
    .flatMap(searchTextBlocks)
}
function paintSearchHighlights(query: string, active: Range) {
  const ranges = visibleSearchBlocks(messagesContainer.value!).flatMap(block => textMatches(block.text, query).flatMap(hit => {
    const range = searchRange(block, hit.start, hit.end)
    return range?.getClientRects().length ? [range] : []
  }))
  setConversationHighlights(paneId, ranges, active)
}
watch([messagesContainer, searchOpen], ([container, open]) => {
  searchObserver?.disconnect()
  if (searchFrame !== undefined) cancelAnimationFrame(searchFrame)
  searchFrame = undefined
  if (!container || !open) return
  searchObserver = new MutationObserver(() => {
    if (!searchTarget || searchFrame !== undefined) return
    searchFrame = requestAnimationFrame(() => {
      searchFrame = undefined
      if (!searchTarget) return
      const { match, query, timelineKey } = searchTarget
      const index = timelineKey ? messages.value.findIndex(message => message.timelineKey === timelineKey)
        : match.entry.messageIndex + (match.entry.segmentId === null ? timelinePrefixLength.value : 0)
      // A grouped result is indexed by the nested entry, not its parent
      // presentation row. Keep the logical target while its DOM is recycled.
      const wrapper = container.querySelector<HTMLElement>(`.tool-entry[data-msg-idx="${index}"]`)
        ?? container.querySelector<HTMLElement>(`[data-search-message-idx="${index}"]`)
      if (!wrapper) { setConversationHighlights(paneId); return }
      const blocks = visibleSearchBlocks(wrapper)
      const expected = match.entry.blocks[match.blockIndex]
      const block = blocks[match.blockIndex]?.text === expected ? blocks[match.blockIndex] : blocks.find(item => item.text === expected)
      const range = block && searchRange(block, match.start, match.end)
      const hit = range && textMatches(range.toString(), query)[0]
      if (range && hit?.start === 0 && hit.end === range.toString().length && range.getClientRects().length) paintSearchHighlights(query, range)
      else clearSearchHighlights()
    })
  })
  searchObserver.observe(container, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['open', 'style', 'class'] })
}, { flush: 'post' })
watch(viewingPhysicalId, clearSearchHighlights)
onUnmounted(() => {
  searchObserver?.disconnect()
  if (searchFrame !== undefined) cancelAnimationFrame(searchFrame)
  clearSearchHighlights()
})

// ── Send message ──────────────────────────────────────────────────────────────

function handleKeyDown(e: KeyboardEvent): void {
  if (sessionReferenceMenu.value?.handleKeyDown(e)) return
  if (slashMenu.value?.handleKeyDown(e)) return
  const intent = composerSubmitIntent(e, mobileLayout.value)
  if (intent) {
    e.preventDefault()
    void sendMessage(undefined, { queue: intent === 'queue' })
  }
}

function activeInlineDraft(requestId: string | undefined) {
  const draft = inlineDraft.value
  if (!draft || draft.requestId !== requestId || !isWaitingOnInline(requestId) || submissionBusy.value
    || !props.visible || !composerVisible.value || !chatRouteActive.value || pastingFiles.value || pickingContext.value
    || imageEditsBusy.value.size > 0) return
  return draft
}

function clearInlineComposer(draft: NonNullable<typeof inlineDraft.value>, index: number) {
  const composer = draft.composers[index]!
  revokeChatAttachmentPreviews(composer.attachments)
  composer.attachments = []
  composer.text = ''
  if (draft.focused === index) draft.focused = undefined
}

function focusInlineQuestion(requestId: string | undefined, index: number) {
  const draft = activeInlineDraft(requestId)
  if (!draft?.composers[index]) return
  draft.focused = index
  composerError.value = ''
  void nextTick(() => {
    if (inlineDraft.value === draft && inlineTarget.value === index) {
      chatInput.value?.focus()
      autoResize()
    }
  })
}

async function postInlineAnswers(request: InlineAskRequest, values: readonly (InlineAskAnswer | undefined)[]) {
  const answers = validateInlineAnswers(request.questions, values)
  if (!answers || !isWaitingOnInline(request.id)) return false
  const accepted = await yieldQuestion.value?.submitRound(request.id, answers)
  if (accepted && activeSessionId.value === request.sessionId) {
    refreshDirectHistory()
    void refreshSessionActivity()
  }
  return accepted === true
}

function chooseInlineOption(requestId: string | undefined, index: number, option: string) {
  const draft = activeInlineDraft(requestId)
  const request = inlineAsk.value
  if (!draft || !request?.questions[index]?.options.includes(option) || currentRequest.value?.state.stopping) return
  composerError.value = ''
  if (request.questions.length === 1) { void postInlineAnswers(request, [{ option }]); return }
  clearInlineComposer(draft, index)
  draft.answers[index] = { option }
}

function submitStagedInlineAnswers(requestId: string | undefined) {
  const draft = activeInlineDraft(requestId)
  const request = inlineAsk.value
  if (!draft || !request || request.questions.length < 2 || currentRequest.value?.state.stopping) return
  if (draft.composers.some(composer => composer.text.trim() || composer.attachments.length)) {
    composerError.value = t('Send your draft answer in the message box before submitting all answers.')
    return
  }
  void postInlineAnswers(request, draft.answers)
}

const uploadProgress = ref<{ done: number; total: number }>()
const uploadRetry = shallowRef<{ queue?: boolean; run: () => Promise<void> }>()
let currentUpload: AbortController | undefined
function cancelUpload() { currentUpload?.abort() }
watch(submittingMessage, busy => { if (busy) uploadRetry.value = undefined }, { flush: 'sync' })
watch([inlineDraftKey, pendingAttachments, () => activeAsk.value?.id], () => { uploadRetry.value = undefined }, { flush: 'sync' })

// The retry action exists only for the upload phase. Never replay a POST
// whose admission is unknown, including an unconfirmed answer submission.
async function uploadDraft(chatId: string, attachments: PendingChatAttachment[], signal: AbortSignal,
  opts?: Parameters<typeof sendMessage>[1], overrideContent?: string) {
  uploadRetry.value = undefined
  if (!attachments.length) return []
  const transfer = new AbortController()
  const draftKey = inlineDraftKey.value
  currentUpload = transfer
  uploadProgress.value = { done: 0, total: attachments.length }
  try {
    const results = await uploadChatAttachments(props.apiBase, chatId, attachments,
      AbortSignal.any([signal, transfer.signal]), fetch, opts?.parentSessionId, {
        quality: photoQuality.value,
        progress(done) {
          if (currentUpload === transfer && uploadProgress.value) uploadProgress.value.done = done
        },
      })
    transfer.signal.throwIfAborted()
    return results
  } catch (error) {
    if (!signal.aborted && currentUpload === transfer && draftKey === inlineDraftKey.value && overrideContent === undefined) {
      uploadRetry.value = { queue: opts?.queue, run: () => sendMessage(undefined, opts) }
    }
    if (transfer.signal.aborted) throw new Error(t('Upload cancelled. Draft kept.'))
    throw error
  } finally {
    if (currentUpload === transfer) {
      currentUpload = undefined
      uploadProgress.value = undefined
    }
  }
}

async function stageInlineCustomAnswer(): Promise<void> {
  const request = inlineAsk.value
  const draft = activeInlineDraft(request?.id)
  const index = inlineTarget.value
  const composer = draft?.composers[index]
  if (!request || !draft || !composer || currentRequest.value?.state.stopping) return
  const text = composer.text.trim()
  const attachments = [...composer.attachments]
  if (!text && !attachments.length) return
  if (text.length > MAX_YIELD_CUSTOM_TEXT_LENGTH) {
    composerError.value = t('Keep your answer within {MAX_YIELD_CUSTOM_TEXT_LENGTH} characters, then send it again.', { MAX_YIELD_CUSTOM_TEXT_LENGTH })
    return
  }
  const stagedCount = draft.answers.reduce((count, answer, i) => count + (i !== index && answer && 'text' in answer ? answer.media?.length ?? 0 : 0), 0)
  if (stagedCount + attachments.length > MAX_ANSWER_ATTACHMENTS) {
    composerError.value = t('Attach up to {MAX_ANSWER_ATTACHMENTS} files, then send your answer again.', { MAX_ANSWER_ATTACHMENTS })
    return
  }
  const generation = sessionSelectionGeneration
  const controller = new AbortController()
  sendRequest = controller
  submittingMessage.value = true
  composerError.value = ''
  let staged = false
  let accepted = false
  const stillCurrent = () => !controller.signal.aborted && generation === sessionSelectionGeneration && inlineDraft.value === draft
    && inlineTarget.value === index && isWaitingOnInline(request.id) && !currentRequest.value?.state.stopping
  try {
    if (attachments.length) inlineAttachmentUpload = controller
    const uploaded = attachments.length
      ? await uploadDraft(request.sessionId.replace('web:', ''), attachments, controller.signal) : []
    if (inlineAttachmentUpload === controller) inlineAttachmentUpload = undefined
    if (!stillCurrent()) return
    // Media is structured; don't expose the transport's attachment markup as the human answer.
    const answer: InlineAskAnswer = { text: text || t('See attached files.'), ...(uploaded.length ? { media: uploaded.map(item => item.path) } : {}) }
    if (request.questions.length === 1) accepted = await postInlineAnswers(request, [answer])
    else {
      clearInlineComposer(draft, index)
      draft.answers[index] = answer
      staged = true
    }
  } catch (error) {
    if (stillCurrent()) composerError.value = error instanceof Error ? error.message : t('Could not send your answer. Check the connection and retry.')
  } finally {
    if (inlineAttachmentUpload === controller) inlineAttachmentUpload = undefined
    finishSubmission(controller, accepted)
  }
  if (staged) await nextTick(() => {
    if (inlineDraft.value !== draft) return
    if (inlineTarget.value >= 0) chatInput.value?.focus({ preventScroll: true })
    else messagesContainer.value?.querySelector<HTMLButtonElement>('[data-inline-ask-submit]')?.focus()
  })
}

async function sendQuestionAnswer(question: AskRequest, text: string, attachments: PendingChatAttachment[]): Promise<void> {
  const sessionId = activeSessionId.value
  const generation = sessionSelectionGeneration
  const controller = new AbortController()
  const submittedText = inputText.value
  if (text.length > MAX_YIELD_CUSTOM_TEXT_LENGTH) { composerError.value = t('Keep your answer within {MAX_YIELD_CUSTOM_TEXT_LENGTH} characters, then send it again.', { MAX_YIELD_CUSTOM_TEXT_LENGTH: MAX_YIELD_CUSTOM_TEXT_LENGTH }); return }
  if (attachments.length > MAX_ANSWER_ATTACHMENTS) { composerError.value = t('Attach up to {MAX_ANSWER_ATTACHMENTS} files, then send your answer again.', { MAX_ANSWER_ATTACHMENTS: MAX_ANSWER_ATTACHMENTS }); return }
  submittingMessage.value = true
  sendRequest = controller
  composerError.value = ''
  let accepted = false
  const admitted = composerDraft.clearSubmitting()
  if (chatInput.value) chatInput.value.style.height = 'auto'
  try {
    const uploaded = await uploadDraft(sessionId.replace('web:', ''), attachments, controller.signal)
    if (controller.signal.aborted || generation !== sessionSelectionGeneration) return
    const content = composeImageReferenceMessage(text, uploaded) || 'See attached files.'
    if (content.length > MAX_YIELD_CUSTOM_TEXT_LENGTH) throw new Error(t('Your answer and image references exceed {MAX_YIELD_CUSTOM_TEXT_LENGTH} characters. Shorten the answer and retry.', { MAX_YIELD_CUSTOM_TEXT_LENGTH: MAX_YIELD_CUSTOM_TEXT_LENGTH }))
    if (!yieldQuestion.value) throw new Error(t('The question is unavailable. Reload it before sending your answer.'))
    if (!await yieldQuestion.value.submitCustom(question.id, content, uploaded.map(item => item.path))) return
    accepted = true
    if (admitted) admitted()
    if (controller.signal.aborted || generation !== sessionSelectionGeneration) return
    clearPendingAttachments()
    contextItems.value = []
    if (chatInput.value) chatInput.value.style.height = 'auto'
    void refreshSessionActivity()
  } catch (error) {
    if (!controller.signal.aborted && generation === sessionSelectionGeneration) {
      composerError.value = error instanceof Error ? error.message : t('Could not send your answer. Check the connection and retry.')
    }
  } finally {
    if (!accepted && generation === sessionSelectionGeneration) {
      composerDraft.restoreUnsent(composerKey.value, submittedText)
    }
    finishSubmission(controller, accepted)
  }
}

/** Transient output; persisted history is authoritative after resets and completion. */
interface StreamState { accumulated: string; timestamp?: string; responseContext?: ResponseContext; media?: string[] }

/** A decoded chat event emitted by the web channel. */
interface StreamPayload {
  event?: 'response' | 'tool_call' | 'tool_result' | 'session_message' | 'turn_finished' | 'command_result'
  receipt?: CommandReceipt
  content?: string
  mediaSource?: string
  done?: boolean
  media?: string[]
  usage?: CostUsage & { promptTokens: number; completionTokens: number; totalTokens: number }
  toolCall?: { name: string; arguments: Record<string, unknown> }
  toolCallId?: string
  toolName?: string
  message?: unknown
  responseContext?: unknown
}

function isStreamPayload(value: unknown): value is StreamPayload {
  if (!isRecord(value)
    || (value.event !== undefined && !['response', 'tool_call', 'tool_result', 'session_message', 'turn_finished', 'command_result'].includes(String(value.event)))
    || (value.content !== undefined && typeof value.content !== 'string')
    || (value.mediaSource !== undefined && typeof value.mediaSource !== 'string')
    || (value.done !== undefined && typeof value.done !== 'boolean')
    || (value.media !== undefined && (!Array.isArray(value.media) || !value.media.every(item => typeof item === 'string')))
    || (value.toolCallId !== undefined && typeof value.toolCallId !== 'string')
    || (value.toolName !== undefined && typeof value.toolName !== 'string')
    || (value.toolCall !== undefined && (!isRecord(value.toolCall) || typeof value.toolCall.name !== 'string' || !isRecord(value.toolCall.arguments)))
    || (value.usage !== undefined && (!isRecord(value.usage) || !validCostUsage(value.usage) || !['promptTokens', 'completionTokens', 'totalTokens'].every(key => {
      const count = isRecord(value.usage) ? value.usage[key] : undefined
      return typeof count === 'number' && Number.isFinite(count) && count >= 0
    })))) return false
  if (value.event === 'session_message') return !!parseLiveSessionMessage(value.message)
  if (value.event === 'command_result') return value.done === isCommandReceipt(value.receipt)
  if (value.event === 'turn_finished') return value.done === ['completed', 'failed', 'cancelled'].includes(String(value.status)) && typeof value.turnId === 'string'
  return true
}

/**
 * Apply a validated shared-feed payload. Returns true at the end of a turn.
 */
function applyStreamPayload(payload: StreamPayload, state: StreamState): boolean {
  const event = payload.event ?? 'response'
  if (event === 'session_message') {
    if (isLegacyVideoEvent(payload.message) || isQQDeliveryEvent(payload.message) || isSessionLocalSnapshot(payload.message)) return false
    const parsed = parseLiveSessionMessage(payload.message)
    if (!parsed) throw new Error(t('Invalid live event message'))
    const eventId = 'eventMeta' in parsed ? parsed.eventMeta.attrs['event-id'] : undefined
    if (eventId && messages.value.some(message => message.eventMeta?.attrs['event-id'] === eventId)) return false
    flushStreamResponse(state)
    messages.value.push({ ...parsed, media: payload.media })
    void loadSessionList()
    scrollToBottom()
    return false
  }
  streamPhase.value = event === 'tool_call' ? 'tool' : 'llm'

  if (event === 'tool_call') {
    // Flush any pending response text
    flushStreamResponse(state)
    streamingToolCallData.value = payload.toolCall ?? null
    const draft = generationFeed.current.value
    const context = parseResponseContext(payload.responseContext)
    const matched = draft && (!context || context.responseId === draft.responseId)
    if (matched) generationFeed.clear()
    messages.value.push({
      role: 'assistant', event: 'tool_call', content: payload.content ?? '', timestamp: new Date().toISOString(),
      ...(matched && draft.tools.length ? { timelineKey: liveKey(draft.responseId, 'tools') } : {}),
      toolCall: payload.toolCall, toolCallId: payload.toolCallId, toolName: payload.toolName,
    })
    scrollToBottom()
  } else if (event === 'tool_result') {
    messages.value.push({
      role: 'assistant', event: 'tool_result', content: payload.content ?? '',
      media: payload.media?.flatMap(path => {
        if (isHistoryImage(path)) return [path]
        const url = mobileResources.resolve(buildMediaUrl(props.apiBase, activeSessionId.value, path))
        return url ? [url] : []
      }),
      toolCallId: payload.toolCallId, toolName: payload.toolName, timestamp: new Date().toISOString(),
    })
    if (['delegate', 'subagent', 'call'].some(name => payload.toolName === name || streamingToolCallData.value?.name === name)) void loadSessionList()
    scrollToBottom()
  } else {
    // response event
    flushStreamingTool()
    const context = parseResponseContext(payload.responseContext)
    if (state.responseContext?.responseId !== context?.responseId) flushStreamResponse(state)
    const draft = generationFeed.current.value
    if (draft && (!context || draft.responseId === context.responseId)) {
      if (messagesContainer.value && readingSelection(messagesContainer.value)) {
        browseHistory()
        historyLeftBottom = true
      }
      streamTimelineKey.value = liveKey(draft.responseId, 'body')
      generationFeed.acceptResponse(!payload.done)
    }
    streamTimelineKey.value ??= `timeline-${++timelineKeySequence}`
    state.responseContext = context
    streamResponseContext.value = context
    if (payload.media?.length) {
      state.media = [...new Set([...(state.media ?? []), ...payload.media])]
      streamMedia.value = state.media
      state.timestamp ??= new Date().toISOString()
      streamTimestamp.value = state.timestamp
    }
    const source = payload.mediaSource ?? payload.content
    if (source) {
      state.timestamp ??= new Date().toISOString()
      state.accumulated += source
      streamContent.value = state.accumulated
      streamTimestamp.value = state.timestamp
      scrollToBottom()
    }
  }

  if (payload.done) {
    detailsRevision.value++
    streamPhase.value = undefined
    flushStreamingTool()
    flushStreamResponse(state, payload.usage)
    scrollToBottom()
    return true
  }
  return false
}

function flushStreamResponse(state: StreamState, usage?: ChatMsg['usage']) {
  if (state.accumulated || state.media?.length || usage) {
    const attachmentBody = messageAttachments(state.accumulated, state.media, true)
    const { text, paths, options } = attachmentBody
    messages.value.push({ role: 'assistant', content: text, attachmentBody, timestamp: state.timestamp, timelineKey: streamTimelineKey.value,
      responseContext: state.responseContext, ...(usage ? { usage } : {}), ...(paths.length ? { media: paths } : {}), ...(options?.length ? { options } : {}) })
  }
  state.accumulated = ''
  state.timestamp = undefined
  state.responseContext = undefined
  state.media = undefined
  resetStreamPresentation()
}

function resetStreamPresentation() {
  streamTimelineKey.value = undefined
  streamContent.value = ''
  streamTimestamp.value = undefined
  streamResponseContext.value = undefined
  streamMedia.value = []
}

function sendTranscript(text: string) {
  if (desktop.value) return
  // Never submit staged content, commands, answers, or guidance as a side effect of dictation.
  const transcriptOnly = inputText.value === text && !pendingAttachments.value.length && !contextItems.value.length
    && !inputReferences.value.length && !selectedWorkflowReference.value && !manuallyAttachedReferences.value.length
    && !otioReferences.value.length && !gltfReferences.value.length
  if (transcriptOnly && canSend.value && !requestBusy.value
    && !inlineAsk.value && !answeringQuestion.value && !awaitingCall.value && !composerComposing.value
    && paneActive.value && props.keyboardActive && chatRouteActive.value && !loadingHistory.value && !viewingPhysicalId.value) {
    void sendMessage()
  }
}

const realtimeSession = computed(() => {
  const session = activeSession.value
  return !!session && session.sessionId.startsWith('web:chat-') && (session.agentType ?? 'general') === 'general' && !session.createdBySessionId && !session.teamParentSessionId
    && !session.parentToolCallId && !session.automation && !session.automationReplyTo && !session.sessionKind && !session.channelSource
    && canStartTurn.value && props.selectedOwner && !props.inspection && !props.embedded
})
const desktopTarget = computed(() => {
  const dir = currentWorkdir.value
  if (!realtimeSession.value || props.automationRun || !dir || dir.available === false || dir.nodeId === 'layerfs') return
  const remote = dir.kind === 'remote'
  // Main advertises a device UUID for display, but executes through the local workdir.
  const node = remote ? dir.nodeId : 'local'
  if (!node?.trim() || (remote && node === 'local')) return
  const name = dir.nodeName?.trim() || node
  return {
    node, label: remote ? `Child · ${name}` : dir.nodeName ? `Main · ${name}` : 'Main',
    identity: JSON.stringify([props.apiBase, props.projectId, route.fullPath, activeSessionId.value, dir.kind, dir.nodeId ?? node]),
  }
})
const desktopValid = computed(() => !!desktop.value && desktop.value.identity === desktopTarget.value?.identity)
const manualAnswerOnly = computed(() => !!activeAsk.value || !!inlineAsk.value || answeringQuestion.value || awaitingAskSnapshot.value)
const realtimeAllowed = computed(() => realtimeSession.value && (desktop.value ? desktopValid.value && !manualAnswerOnly.value : !remoteConversation.value && !draftRemote.value)
  && paneActive.value && props.keyboardActive && conversationFocused.value && composerVisible.value && chatRouteActive.value)
function enableDesktop() {
  if (!desktopPreview.value || !desktopTarget.value || currentRecovery.value || submissionBusy.value || requestBusy.value || manualAnswerOnly.value) return
  desktop.value = { ...desktopTarget.value, key: Symbol() }
  desktopPreview.value = false
  clearQueueModifier()
}
function stopDesktop(key: symbol, turn?: string | null) {
  // Only a direct control gesture can stop an unacknowledged submission.
  if (desktop.value?.key !== key || (turn !== undefined && (!turn || turn !== desktopTurn.value))) return
  composer.value?.cancelAudio()
  void desktopControl.value?.stop()
}
function disableDesktop() {
  if (desktop.value) stopDesktop(desktop.value.key)
  desktop.value = undefined
  desktopControl.value = undefined
  desktopPreview.value = false
}
// A target change must not silently turn a desktop instruction into a general chat message.
watch(() => desktopTarget.value?.identity, () => {
  desktopPreview.value = false
  if (desktop.value) {
    stopDesktop(desktop.value.key)
    desktop.value = { ...desktop.value, identity: '' }
  }
}, { flush: 'sync' })
function desktopEscape(event: KeyboardEvent) {
  if (event.key !== 'Escape' || !desktop.value || !paneActive.value || !props.keyboardActive || !conversationFocused.value || !chatRouteActive.value) return
  stopDesktop(desktop.value.key)
}
window.addEventListener('keydown', desktopEscape, true)
onUnmounted(() => {
  window.removeEventListener('keydown', desktopEscape, true)
  disableDesktop()
})
// Capture the receipt when a speech segment closes, before asynchronous ASR. Never
// promote a late correction to a new desktop task or retarget it to a newer one.
const desktopTurn = computed(() => {
  if (!desktopValid.value || manualAnswerOnly.value) return null
  if (!requestBusy.value) return ''
  const control = desktopControl.value
  const liveId = activeRequestIds.value[activeSessionId.value]
  if (!control || control !== currentRequest.value || control.state.phase !== 'active' || control.state.stopping
    || control.state.sessionId !== activeSessionId.value || !control.state.requestId || (liveId && liveId !== control.state.requestId)) return null
  return control.state.requestId
})
const guideTails = new Map<string, Promise<void>>()
function guideDesktop(content: string, requestId: string, signal: AbortSignal) {
  const binding = desktop.value
  const id = activeSessionId.value
  if (!binding || !requestId || requestId !== desktopTurn.value) return
  const previous = guideTails.get(requestId) ?? Promise.resolve()
  const pending = previous.then(async () => {
    if (signal.aborted || binding !== desktop.value || id !== activeSessionId.value || requestId !== desktopTurn.value
      || !realtimeAllowed.value || !document.hasFocus() || document.hidden || loadingHistory.value || composerComposing.value) return
    const response = await fetch(buildUrl('/api/chat/send'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ chatId: id.replace('web:', ''), senderId: 'admin', stream: false, content,
        realtime: true, delivery: 'realtime', realtimeDesktop: true, realtimeTarget: binding.node, realtimeGuide: requestId }),
    })
    const receipt: unknown = await response.json()
    if (!response.ok || !isRecord(receipt) || receipt.chatId !== id.replace('web:', '') || receipt.requestId !== requestId) throw new Error()
  }).catch(() => {
    if (desktop.value === binding && requestId === desktopTurn.value) composerError.value = t('Desktop correction was not confirmed. Check the running task.')
  }).finally(() => {
    if (guideTails.get(requestId) === pending) guideTails.delete(requestId)
  })
  guideTails.set(requestId, pending)
}
function realtimeReady(id: string, signal?: AbortSignal) {
  return !signal?.aborted && realtimeAllowed.value && id === activeSessionId.value && document.hasFocus() && !document.hidden
    && !loadingHistory.value && !activeAsk.value && !inlineAsk.value && !answeringQuestion.value && !awaitingAskSnapshot.value
    && !composerComposing.value && !stageError.value && !currentRecovery.value
    && isSettledRequestActivity(sessionStages.value[id], activeRequestIds.value[id])
}
function sendRealtimeText(text: string, sessionId: string, signal: AbortSignal, key?: symbol, turn?: string | null) {
  if (key !== desktop.value?.key || (key && (turn !== desktopTurn.value || turn === null))) return
  if (signal.aborted || sessionId !== activeSessionId.value) return
  if (!text.trim() || text.trimStart().startsWith('/')) {
    composerError.value = t('Voice commands starting with / are not sent.')
    return
  }
  if (key && turn) {
    guideDesktop(text, turn, signal)
    return
  }
  if (!realtimeReady(sessionId, signal) || submissionBusy.value || requestBusy.value || pickingContext.value
    || pastingFiles.value || savingSettings.value || imageEditsBusy.value.size || providerNotice.value) {
    composerError.value = t('Chat is busy or unavailable. Speech was not sent. Try again when idle.')
    return
  }
  void sendMessage(text, { realtime: signal })
}

async function sendMessage(overrideContent?: string, opts?: {
  realtime?: AbortSignal
  composeFirst?: boolean
  copilotBackground?: import('../compose-first.ts').FirstMessage['copilotBackground']
  queue?: boolean
  parentSessionId?: string
  retry?: boolean
  retryContent?: string
  retryMedia?: string[]
  failedDelivery?: ChatMsg
}): Promise<void> {
  if (mobilePreview?.value?.length) return
  const binding = desktop.value
  if (binding && (opts?.queue || opts?.retry || opts?.failedDelivery || opts?.composeFirst || opts?.parentSessionId || opts?.copilotBackground
    || (overrideContent !== undefined && !opts?.realtime) || !desktopValid.value || (opts?.realtime && manualAnswerOnly.value))) return
  const desktopTask = binding && !manualAnswerOnly.value ? binding : undefined
  const realtime = !!opts?.realtime || !!desktopTask
  if (desktopTask) {
    const text = (overrideContent ?? inputText.value).trim()
    if (!text || text.startsWith('/') || pendingAttachments.value.length || contextItems.value.length || inputReferences.value.length
      || selectedWorkflowReference.value || manuallyAttachedReferences.value.length || otioReferences.value.length || gltfReferences.value.length) {
      composerError.value = t('Desktop control accepts plain text only. Remove attachments, references and commands.')
      return
    }
    if (requestBusy.value || !realtimeReady(activeSessionId.value, opts?.realtime)) return
  } else if (binding && !answeringQuestion.value) return
  const retry = opts?.retry === true || !!opts?.failedDelivery
  if (opts?.failedDelivery?.realtime || (opts?.retry && lastTurnRealtime.value)) return
  if (!canStartTurn.value && (!canReplyToMember.value || retry || opts?.queue || overrideContent !== undefined)) return
  if (inlineAsk.value) {
    if (!retry && overrideContent === undefined) await stageInlineCustomAnswer()
    return
  }
  if (!canStartTurn.value) {
    if (activeAsk.value && canSend.value) await sendQuestionAnswer(activeAsk.value, inputText.value.trim(), [...pendingAttachments.value])
    return
  }
  if (awaitingAskSnapshot.value) return
  if (modelSelection?.loading.value || modelSelection?.error.value) {
    composerError.value = t('Project models are unavailable. Retry models or update this project’s model settings.')
    return
  }
  if (isExecution.value) {
    composerError.value = t('Tasks and calls are read-only. Send a message in the owning conversation instead.')
    return
  }
  if (props.embedded && !activeSession.value && !opts?.parentSessionId) {
    composerError.value = t('This child conversation is unavailable. Close it and refresh the conversation list.')
    return
  }
  const submittedText = inputText.value
  const draftContent = realtime ? (overrideContent ?? submittedText.trim()) : retry ? '' : composeChatMessage(overrideContent ?? submittedText.trim(), contextItems.value)
  // Global composition has no implicit selection in the destination workbench.
  const selectedReference = opts?.composeFirst ? undefined : selectedWorkflowReference.value
  const referenceItems = selectedReference
    ? [...manuallyAttachedReferences.value, selectedReference]
    : inputReferences.value
  if (!realtime && !retry && referenceItems.length > 8) { composerError.value = t('Attach up to 8 workflow references.'); return }
  const references = realtime || retry ? [] : captureInputReferences(referenceItems)
  let referenceDraftKey = composerKey.value
  const isCommand = !retry && draftContent.trimStart().startsWith('/')
  // Commands, question replies and retries leave staged timeline context untouched.
  const sentOtioReferences = retry || isCommand || answeringQuestion.value || overrideContent !== undefined ? [] : otioReferences.value
  const sentGltfReferences = retry || isCommand || answeringQuestion.value || overrideContent !== undefined ? [] : gltfReferences.value
  const content = composeGltfReferenceMessage(composeOtioReferenceMessage(draftContent, sentOtioReferences), sentGltfReferences)
  if (references.length && (isCommand || answeringQuestion.value)) {
    composerError.value = t('Remove workflow references before sending a command or answering a question.')
    return
  }
  const attachments = realtime || retry ? [] : [...pendingAttachments.value, ...sentOtioReferences.flatMap(item => item.attachment ? [item.attachment] : [])]
  const model = explicitModel.value
  const savedDraftKey = !realtime && !opts?.composeFirst && pendingDraftSettings.value ? draftSettingsKey.value : undefined
  if (!retry && remoteConversation.value && (attachments.some(item => !isRemoteChatMedia(item.file)) || (contextItems.value.length && !isSameMachineAsExecution.value))) {
    composerError.value = t('Remove unsupported attachments and file or folder context before sending to a remote workspace.')
    return
  }
  if ((!content && !retry && attachments.length === 0 && references.length === 0) || submissionBusy.value || currentRequest.value?.state.stopping
    || retry && requestBusy.value
    || pickingContext.value || pastingFiles.value || savingSettings.value || imageEditsBusy.value.size > 0) return
  if (!retry && !opts?.queue && answeringQuestion.value && activeAsk.value) {
    await sendQuestionAnswer(activeAsk.value, content, attachments)
    return
  }
  if (providerBlocksSubmission(providerNotice.value, false, !!opts?.queue)) return
  const followUp = requestBusy.value
  takeOverReading()
  historyBrowsing.value = false
  historyLeftBottom = false
  submittingMessage.value = true
  const generation = sessionSelectionGeneration
  const controller = new AbortController()
  sendRequest = controller
  const priorRecoveryId = currentRecovery.value?.id
  const control = createChatRequestControl(props.apiBase, () => controller.abort())
  if (desktopTask) desktopControl.value = control
  if (realtime) realtimeSubmission = { controller, control }
  // Desktop actions may focus another window or show an ask. Losing capture
  // is not an instruction to stop the already submitted desktop task.
  if (opts?.realtime && !desktopTask) {
    const signal = opts.realtime
    // Never look up the current request on abort: it could already belong to another input.
    const stop = () => { void control.stop() }
    signal.addEventListener('abort', stop, { once: true })
    const release = watch(() => control.state.phase, phase => {
      if (phase === 'finished') { signal.removeEventListener('abort', stop); release() }
    }, { flush: 'sync' })
  }
  if (activeSessionId.value) {
    if (!followUp) requestControls.set(activeSessionId.value, control)
  } else draftRequest.value = control
  const startingDraft = !activeSessionId.value
  const captureDraft = draft.value
  const captureDraftKey = gltfDraftKey.value
  const captureApiBase = props.apiBase
  const captureProjectId = props.projectId || liveProjectId(captureApiBase)
  const confirmResume = !startingDraft && !retry && !isCommand && !props.embedded && paneActive.value && !viewingPhysicalId.value
    ? attentionSubmission(captureApiBase, captureProjectId, activeSessionId.value) : undefined
  preparingSend.value = startingDraft
  composerError.value = ''
  let accepted = false
  let submitted = false
  let rejected = false
  let messageAdded = retry
  let optimisticMessage: ChatMsg | undefined
  const visibleOptimistic = () => optimisticMessage
    && (messages.value.find(message => message.timelineKey === optimisticMessage?.timelineKey) ?? optimisticMessage)
  const clearedComposer = !retry && overrideContent === undefined
  const admitted = clearedComposer && composerDraft.clearSubmitting()
  if (clearedComposer && chatInput.value) chatInput.value.style.height = 'auto'

  try {
    const sessionId = activeSessionId.value || await captureDraft.prepare(controller.signal)
    if (controller.signal.aborted || generation !== sessionSelectionGeneration) return
    // Register before switching tabs or reporting the allocated ID. A scratch
    // send must never pick up an unrelated registration for its new session.
    const scratchCaptureReady = startingDraft && !draftRemote.value && sentGltfReferences.length > 0
      && !Object.keys(gltfCaptureChatHeaders(captureApiBase, captureProjectId, sessionId)).length
      && await prepareGltfDraftCapture(sentGltfReferences, () => !disposed && paneActive.value
        && !activeSessionId.value && captureDraft === draft.value && captureDraftKey === gltfDraftKey.value
        && props.apiBase === captureApiBase && (props.projectId || liveProjectId(props.apiBase)) === captureProjectId
        && generation === sessionSelectionGeneration ? gltfReferences.value : null,
      { apiBase: captureApiBase, projectId: captureProjectId, sessionId }, controller.signal)
    if (controller.signal.aborted || generation !== sessionSelectionGeneration) return
    const scratchCaptureHeaders = scratchCaptureReady ? gltfCaptureChatHeaders(captureApiBase, captureProjectId, sessionId) : {}
    if (!followUp) requestControls.set(sessionId, control)
    draftRequest.value = undefined
    // An older history response must not overwrite the optimistic submission.
    historyRequest?.abort()
    historyRequest = undefined
    loadingHistory.value = false
    if (startingDraft) {
      currentWorkdir.value = draftRemote.value
        ? { kind: 'remote', displayPath: draftRemote.value.displayPath ?? null }
        : { kind: 'local', displayPath: draft.value.folder?.path ?? null }
    }
    if (startingDraft) {
      referenceDraftKey = composerDraftKey(props.apiBase, props.projectId ?? '', sessionId)
      if ('migrate' in composerDraft) composerDraft.migrate(referenceDraftKey)
      else composerDraft.promote(sessionId, submittedText)
      referenceDraft.migrate(referenceDraftKey)
      otioReferenceDraft.migrate(referenceDraftKey)
      gltfReferenceDraft.migrate(referenceDraftKey)
    }
    if (startingDraft && !sessionsById.value.has(sessionId)) allocatedDraftId.value = sessionId
    if (startingDraft && !captureDraft.folder && !('remote' in captureDraft)) unpersistedDrafts.value.add(sessionId)
    activeSessionId.value = sessionId
    if (!desktopTask && props.managed) emit('prepared', sessionId)
    else if (!desktopTask && !props.embedded) void router.replace({ name: 'chat', params: { projectId: props.projectId, sessionId }, query: startingDraft || opts?.parentSessionId ? {} : route.query })
    preparingSend.value = false
    workbench.value?.showConversation()
    diagnosisOpen.value = false
    clearSelection()
    if (!followUp && !isCommand) {
      streaming.value = true
      streamPhase.value = 'llm'
      resetStreamPresentation()
      streamingToolCallData.value = null
    }
    scrollToBottom()

    const chatId = sessionId.replace('web:', '')
    const uploadedAttachments = realtime || retry ? [] : await uploadDraft(chatId, attachments, controller.signal, opts, overrideContent)
    const uploadedMedia = retry ? (opts?.retryMedia ?? []).filter(path => !isHistoryImage(path)) : uploadedAttachments.map(attachment => attachment.path)
    const messageContent = composeImageReferenceMessage(content, uploadedAttachments)
    if (controller.signal.aborted || generation !== sessionSelectionGeneration) return
    connectEventStream(chatId)
    if (!eventStream) throw new Error(t('Live updates are unavailable. Retry before sending.'))
    await eventStream.ready(controller.signal)
    if (controller.signal.aborted || generation !== sessionSelectionGeneration) return
    if (!canStartTurn.value || sessionId !== activeSessionId.value || captureApiBase !== props.apiBase
      || captureProjectId !== (props.projectId || liveProjectId(props.apiBase))) return
    const payload: Record<string, unknown> = {
      chatId,
      senderId: 'admin',
      stream: false,
    }
    if (realtime) {
      if (binding !== desktop.value || !realtimeReady(sessionId, opts?.realtime) || control !== currentRequest.value) {
        composerError.value = t('Chat is busy or unavailable. Speech was not sent. Try again when idle.')
        return
      }
      // Older servers ignore unknown flags but reject unknown delivery modes.
      payload.realtime = true
      payload.delivery = 'realtime'
      if (desktopTask) {
        payload.realtimeDesktop = true
        payload.realtimeTarget = desktopTask.node
      }
    } else if (opts?.queue && !retry) payload.delivery = 'queue'
    if (opts?.failedDelivery) {
      // This input never reached model history. A normal admission processes the
      // original uploads again; retry:true would instead rerun the previous turn.
      const failed = opts.failedDelivery
      if (!messages.value.includes(failed) || failed.delivery !== 'failed') return
      payload.content = failed.content
      if (failed.media?.length) payload.media = failed.media
      optimisticMessage = failed
    } else if (retry) {
      payload.retry = true
      // Fallback content used only if the original request never reached the backend.
      if (opts?.retryContent) payload.content = opts.retryContent
      if (uploadedMedia.length > 0) payload.media = uploadedMedia
    } else {
      payload.content = messageContent
      if (opts?.copilotBackground) payload.copilotBackground = opts.copilotBackground
      if (references.length) payload.references = references
      if (uploadedMedia.length > 0) payload.media = uploadedMedia
      if (!isCommand) {
        const msg = reactive<ChatMsg>({ role: 'user', content: messageContent, timestamp: new Date().toISOString(),
          timelineKey: `timeline-${++timelineKeySequence}`, delivery: 'sending' })
        if (realtime) msg.realtime = true
        if (uploadedMedia.length > 0) msg.media = uploadedMedia
        optimisticMessage = msg
        messages.value.push(msg)
      }
      messageAdded = true
    }
    if (opts?.parentSessionId) payload.parentSessionId = opts.parentSessionId
    if (!realtime && (pendingDraftSettings.value || model)) payload.config = { ...pendingDraftSettings.value, ...(model ? { model } : {}) }

    const liveCaptureHeaders = !realtime && !retry ? gltfCaptureChatHeaders(props.apiBase, props.projectId || liveProjectId(props.apiBase), sessionId) : {}
    const captureHeaders = !startingDraft ? liveCaptureHeaders
      : Object.fromEntries(Object.entries(scratchCaptureHeaders).filter(([name, value]) => liveCaptureHeaders[name] === value))
    control.submitting(sessionId)
    submitted = true
    const res = await fetch(buildUrl('/api/chat/send'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...captureHeaders },
      body: JSON.stringify(payload),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
    })

    if (!res.ok) {
      rejected = true
      if (realtime && res.status === 409) throw new Error(t('Chat is busy or unavailable. Speech was not sent. Try again when idle.'))
      if (realtime && (res.status === 400 || res.status === 403)) throw new Error(t('Realtime Agent is unavailable for this chat. Check your session and Main version.'))
      throw new Error(t('Could not send message ({status} {statusText}). Retry when Main is available.', { status: res.status, statusText: res.statusText }))
    }
    const admission: unknown = await res.json()
    if (!isRecord(admission) || admission.chatId !== chatId || typeof admission.requestId !== 'string' || !admission.requestId) {
      throw new Error(t('Main did not confirm the request identity. Refresh activity before retrying; the request may be running.'))
    }
    if (admission.commandReceipt !== undefined && !isCommandReceipt(admission.commandReceipt)) {
      throw new Error(t('Main returned an invalid command result. Refresh the conversation before retrying.'))
    }
    accepted = true
    if (realtime && generation !== sessionSelectionGeneration) {
      control.admitted(admission.requestId)
      return
    }
    if (admitted) admitted()
    unpersistedDrafts.value.delete(sessionId)
    const admittedMessage = visibleOptimistic()
    if (admittedMessage) {
      admittedMessage.requestId = admission.requestId
      admittedMessage.delivery = 'sending'
      delete admittedMessage.imageFailure
    }
    if (!admission.commandReceipt && generation === sessionSelectionGeneration) confirmResume?.(admission.requestId)
    if (!realtime && !retry) referenceDraft.admitted(referenceDraftKey, references)
    if (sentOtioReferences.length) otioReferenceDraft.remove(referenceDraftKey, new Set(sentOtioReferences.map(item => item.key)))
    if (sentGltfReferences.length) gltfReferenceDraft.remove(referenceDraftKey, new Set(sentGltfReferences.map(item => item.key)))
    // The visible text was cleared at submission, not after Main's admission.
    // Do not clear again here: the user may already be composing the next message.
    if (!realtime && !retry && generation === sessionSelectionGeneration) {
      clearPendingAttachments()
      contextItems.value = []
      if (chatInput.value) chatInput.value.style.height = 'auto'
    }
    if (sessionRecoveries.value[sessionId]?.id === priorRecoveryId) delete sessionRecoveries.value[sessionId]
    control.admitted(admission.requestId)
    if (isCommandReceipt(admission.commandReceipt)) {
      control.finish()
      if (generation === sessionSelectionGeneration && !viewingPhysicalId.value) {
        messages.value = mergeCommandResults(messages.value, [admission.commandReceipt])
        detailsRevision.value++
      }
    }
    if (finishedRequests.has(admission.requestId)) control.finish()
    if (savedDraftKey) {
      try { window.localStorage.removeItem(savedDraftKey) }
      catch (cause) { settingsError.value = t('Conversation saved, but draft settings could not be cleared: {value1}', { value1: cause instanceof Error ? cause.message : String(cause) }) }
    }
    if (controller.signal.aborted || generation !== sessionSelectionGeneration) {
      controller.abort()
      return
    }
    if (!realtime) pendingDraftSettings.value = undefined
    void loadSessionList()
  } catch (err) {
    if (controller.signal.aborted || generation !== sessionSelectionGeneration) return
    const failedMessage = visibleOptimistic()
    if (failedMessage && !accepted) failedMessage.delivery = rejected ? 'failed' : 'unconfirmed'
    if (isCommand || followUp || !activeSessionId.value || !messageAdded || rejected || optimisticMessage) {
      composerError.value = err instanceof Error ? err.message : t('Could not start the conversation. Retry.')
      if (opts?.copilotBackground && !accepted) composerError.value += ' ' + t('Copilot background was not confirmed. Check the conversation history before trying again from Imports.')
    } else {
      messages.value.push({ role: 'assistant', content: t('Error: {err}', { err: err }), isError: true, timestamp: new Date().toISOString() })
    }
  } finally {
    if (realtimeSubmission?.controller === controller) realtimeSubmission = undefined
    if (!submitted || rejected) control.finish()
    else if (control.state.phase === 'submitting') control.admitted()
    if (generation === sessionSelectionGeneration) {
      if (clearedComposer && !accepted) {
        composerDraft.restoreUnsent(composerKey.value, submittedText)
      }
      preparingSend.value = false
      if (!followUp && (!accepted || control.state.phase === 'finished')) {
        streaming.value = false
        streamPhase.value = undefined
        resetStreamPresentation()
        streamingToolCallData.value = null
      }
      scrollToBottom()
      finishSubmission(controller, accepted)
      if (followUp) void refreshSessionActivity()
    }
  }
}

/** True when an assistant message is a failed-request notice that can be retried. */
function isErrorMessage(msg: ChatMsg): boolean {
  if (msg.role !== 'assistant') return false
  if (msg.isError === true) return true
  return typeof msg.content === 'string' && msg.content.startsWith('⚠️ Request failed:')
}

// Never replay a voice-only turn through the ordinary, tool-enabled retry path.
const lastTurnRealtime = computed(() => messages.value.findLast(msg => isUserMessage(msg))?.realtime === true
  || messages.value.at(-1)?.realtime === true)

/** Drop the trailing error notice(s) and retry on existing history (no duplicate prompt). */
function retryLastRequest(): void {
  if (lastTurnRealtime.value || !canStartTurn.value || requestBusy.value || providerNotice.value) return
  while (messages.value.length && isErrorMessage(messages.value[messages.value.length - 1])) {
    messages.value.pop()
  }
  // The message being retried (last user bubble) is sent as a fallback so the
  // request still works if the original send never reached the backend.
  const last = resendableUserMessage(messages.value)
  if (last?.delivery === 'failed') {
    void retryDelivery(last)
    return
  }
  const retryContent = last?.content
  const retryMedia = last?.media
  void sendMessage(undefined, { retry: true, retryContent, retryMedia })
}

/** Tool events are committed immediately so parallel results cannot overwrite each other. */
function flushStreamingTool(): void {
  streamingToolCallData.value = null
}

// ── Helpers ───────────────────────────────────────────────────────────────────

// KeepAlive can reset scrollTop while moving the scrollport into detached
// storage. Retain the active position, not a later hidden-layout scroll event.
let retainedHistoryScrollTop = 0
watch([activeSessionId, viewingPhysicalId], () => { retainedHistoryScrollTop = 0 }, { flush: 'sync' })

// Never observe the progressively mounted tail while finding the opening
// boundary. Its timestamp belongs to this visit, not to the shrinking unread set.
const attemptedWindows = new Set<string>()
const historySettled = ref(0)
// A retained tab can receive many replies while hidden. Re-arm before Vue
// binds the old tail, but never displace a reader browsing older history.
watch(canReadReplies, visible => {
  if (!visible) {
    if (opening.value === 'seeking') attemptedWindows.clear()
    return
  }
  if (opening.value === 'reading' && !historyBrowsing.value && !searchOpen.value && !viewingPhysicalId.value && unreadCount.value) {
    attemptedWindows.clear()
    opening.value = 'pending'
  }
}, { flush: 'sync' })
function takeOverReading(): void {
  opening.value = 'reading'
}
// Another device can pass the opening target while earlier pages are loading,
// or while this tab is parked on a missing page. Only retarget before the
// reader takes control; a remote receipt must never scroll an active reader.
watch(() => activeSession.value?.readThrough, through => {
  if (!through || !unreadBoundary.value || through < unreadBoundary.value
    || (opening.value !== 'seeking' && opening.value !== 'blocked')) return
  attemptedWindows.clear()
  unreadBoundary.value = undefined
  opening.value = 'pending'
  if (!unreadCount.value) {
    historyBrowsing.value = false
    historyLeftBottom = false
    scrollToBottom()
  }
})
watch([opening, canReadReplies, () => !!activeSession.value, messagesContainer, loadingHistory,
  historySettled, searchOpen, viewingPhysicalId, () => route.fullPath], async (_, __, onCleanup) => {
  if (opening.value !== 'pending' && opening.value !== 'seeking') return
  const container = messagesContainer.value
  if (!container || !canReadReplies.value || !activeSession.value || searchOpen.value || viewingPhysicalId.value) return
  if (opening.value === 'pending') {
    const first = unreadCount.value ? pendingReads.value.keys().next().value : undefined
    if (!first) {
      if (historyRequest || loadingHistory.value) return
      takeOverReading()
      // A fresh compact/handoff can contain only context and runtime events.
      // Fetch one predecessor, without entering manual history browsing.
      if (!historyBrowsing.value && !olderSegments.value.length && currentHistoryStart.value === 0
        && messages.value.some(msg => msg.isSummary)
        && messages.value.every(msg => msg.isSummary || msg.isSystemEvent)) {
        void prependOlderSegment('opening')
      }
      return
    }
    unreadBoundary.value = first
    browseHistory()
    opening.value = 'seeking'
    return
  }
  if (historyRequest || loadingHistory.value) return
  const time = unreadBoundary.value!
  const index = messages.value.findIndex(message => isReplyAt(message, time))
  if (index < 0) {
    // Reuse normal bounded paging. Missing/deleted replies, errors and a
    // non-advancing cursor must not silently read the latest visible cards.
    const windowKey = JSON.stringify([currentTimelinePhysicalId, currentHistoryStart.value, oldestPhysicalId.value])
    const newestTimestamp = messages.value.findLast(message => !!message.timestamp)?.timestamp
    if (!canLoadOlder.value || attemptedWindows.has(windowKey)
      || newestTimestamp && Date.parse(time) > Date.parse(newestTimestamp)) {
      opening.value = 'blocked'
      return
    }
    attemptedWindows.add(windowKey)
    void prependOlderSegment()
    return
  }
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  const revealed = await revealHistoryIndex(index, controller.signal)
  if (controller.signal.aborted || opening.value !== 'seeking' || !canReadReplies.value) return
  const divider = revealed && container.querySelector<HTMLElement>('.unread-divider')
  if (!divider) { opening.value = 'blocked'; return }
  commitHistoryPosition(container.scrollTop + divider.getBoundingClientRect().top - container.getBoundingClientRect().top - 12)
  scrollWindow()
  historyLeftBottom = container.scrollHeight - container.clientHeight - container.scrollTop > 1
  historyBrowsing.value = historyLeftBottom
  takeOverReading()
})

function browseHistory(): void {
  historyScrollVersion++
  if (!historyBrowsing.value) historyLeftBottom = false
  historyBrowsing.value = true
}

function trackHistoryScroll(): void {
  if (!progressiveActive() || navigatingHistory() || opening.value === 'seeking' || (loadingHistory.value && opening.value === 'loading')) return
  const container = messagesContainer.value
  if (!container) return
  const top = container.scrollTop
  const upward = retainedHistoryScrollTop - top
  retainedHistoryScrollTop = top
  if (progressiveScrollTop !== undefined && Math.abs(top - progressiveScrollTop) < 1) {
    progressiveScrollTop = undefined
    return
  }
  progressiveScrollTop = undefined
  historyScrollVersion++
  const distance = container.scrollHeight - container.scrollTop - container.clientHeight
  const atBottom = distance < 2
  // A smooth jump starts at the bottom; only resume following after returning there.
  if (!atBottom) {
    historyBrowsing.value = true
    historyLeftBottom = true
  }
  else if (historyLeftBottom) historyBrowsing.value = false
  scrollWindow()
  if (upward > 0 && !atBottom) {
    const now = performance.now()
    requestNearbyPage(historyPageLead(container.clientHeight, upward, now - lastUpward))
    lastUpward = now
  } else if (atBottom || upward < 0) resetPaging()
}

let lastUpward = -Infinity
let pendingNearbyPage = false
function resetPaging() {
  lastUpward = -Infinity
  pendingNearbyPage = false
}
function historyWheel(event: WheelEvent) {
  takeOverReading()
  if (event.deltaY < 0 && messagesContainer.value?.scrollTop === 0) requestNearbyPage()
}
function requestNearbyPage(lead?: number) {
  const container = messagesContainer.value
  if (!container?.clientHeight || !canReadReplies.value || navigatingHistory() || searchOpen.value
    || opening.value !== 'reading' || !historyBrowsing.value || !canLoadOlder.value
    || container.scrollTop > (lead ?? historyPageLead(container.clientHeight, 0, 0))) return
  pendingNearbyPage = loadingHistory.value || !!historyRequest
  if (!pendingNearbyPage) void prependOlderSegment()
}
// An upward gesture may have exhausted the scroll range while a background
// refresh owned the request slot. Recheck *after* the updated rows settle.
watch([loadingHistory, historySettled], async () => {
  if (!pendingNearbyPage || loadingHistory.value || historyRequest) return
  await nextTick()
  if (!pendingNearbyPage) return
  pendingNearbyPage = false
  if (historyBrowsing.value) requestNearbyPage()
})
// A successful prepend already serves gestures made during that request.
// Don't queue another against the old offset before Virtua has shifted it.
watch([currentHistoryStart, oldestPhysicalId], () => { pendingNearbyPage = false }, { flush: 'sync' })
watch([activeSessionId, viewingPhysicalId, canReadReplies, searchOpen, historyBrowsing, () => route.fullPath],
  resetPaging, { flush: 'sync' })

function acceptPendingScroll() {
  const container = messagesContainer.value
  if (!container || Math.abs(container.scrollTop - retainedHistoryScrollTop) < 1) return
  // Both directions matter while reading. A shrinking document that clamps
  // a following scrollport to its new end is not a user gesture.
  if (historyBrowsing.value || (container.scrollTop < retainedHistoryScrollTop
    && container.scrollTop + container.clientHeight < container.scrollHeight - 1)) trackHistoryScroll()
}

function commitHistoryPosition(position: number | 'bottom') {
  const container = messagesContainer.value
  if (!container || disposed || !progressiveActive()) return
  if (position === 'bottom') {
    if (historyBrowsing.value || searchOpen.value || readingSelection(container)) return
    progressiveScrollTop = followCommittedBottom(container, scrollCommit, historyScrollVersion, bottomScrollGeneration)
  } else {
    container.scrollTop = position
    progressiveScrollTop = container.scrollTop
  }
  retainedHistoryScrollTop = progressiveScrollTop
}

function readingSelection(container: HTMLElement) {
  const selection = container.ownerDocument?.getSelection?.()
  return !!selection && !selection.isCollapsed &&
    (container.contains(selection.anchorNode) || container.contains(selection.focusNode))
}
let bottomScrollQueued = false
let bottomScrollRequest = { generation: 0, version: 0 }
let bottomScrollGeneration = 0
watch([activeSessionId, viewingPhysicalId, () => route.fullPath, progressiveActive], () => {
  bottomScrollGeneration++
  progressiveScrollTop = undefined
}, { flush: 'sync' })
watch(progressiveActive, active => {
  if (!active) return
  // Ignore offsets from the hidden scrollport. The history adapter restores
  // the last active position after Vue reattaches the cached pane.
  retainedHistoryScrollTop = 0
  if (!historyBrowsing.value) scrollToBottom()
}, { flush: 'sync' })
function scrollToBottom(): void {
  bottomScrollRequest = { generation: bottomScrollGeneration, version: historyScrollVersion }
  if (bottomScrollQueued) return
  bottomScrollQueued = true
  nextTick(() => {
    bottomScrollQueued = false
    const { generation, version } = bottomScrollRequest
    if (disposed || generation !== bottomScrollGeneration || version !== historyScrollVersion
      || searchOpen.value || historyBrowsing.value || !progressiveActive()) return
    acceptPendingScroll()
    commitHistoryPosition('bottom')
  })
}

function preprocessCustomXml(text: string): string {
  text = text.replace(
    /<available_skills>\s*([\s\S]*?)\s*<\/available_skills>/g,
    (_match, inner: string) => {
      const skills = [...inner.matchAll(/<skill\s+name="([^"]*)">([\s\S]*?)<\/skill>/g)]
      const categories = [...inner.matchAll(/<category\s+name="([^"]*)"\s+count="([^"]*)"\s+skills="([^"]*)">([\s\S]*?)<\/category>/g)]
      if (skills.length === 0 && categories.length === 0) return ''

      const lines: string[] = []

      // Core / uncategorized skills
      if (skills.length > 0) {
        lines.push(...skills.map(([, name, desc]) => `- **${name}** — ${desc.trim()}`))
      }

      // Categorized skill groups
      if (categories.length > 0) {
        for (const [, catName, count, skillNames, desc] of categories) {
          lines.push(`- **${catName}** (${count}) — ${desc.trim()}`)
          lines.push(`  <sub>${skillNames}</sub>`)
        }
      }

      return '### Available Skills\n\n' + lines.join('\n')
    },
  )
  text = text.replace(
    /<available_agent_types>\s*([\s\S]*?)\s*<\/available_agent_types>/g,
    (_match, inner: string) => {
      const items = [...inner.matchAll(/<agent_type\s+name="([^"]*)">([\s\S]*?)<\/agent_type>/g)]
      if (items.length === 0) return ''
      const lines = items.map(([, name, desc]) => `- **${name}** — ${desc.trim()}`)
      return '### Available Agent Types\n\n' + lines.join('\n')
    },
  )
  return text
}

function renderMarkdown(text: string): string {
  if (!text) return ''

  const src = preprocessCustomXml(workflowReferenceDisplay(text))
  const html = marked.render(src)

  return imagePreviewMarkup(mobileResources.html(DOMPurify.sanitize(sanitizeAnswerHtmlRoots(html), {
    // Ordinary Markdown shares the app document. answer-html CSS stays encoded until Shadow DOM mounting.
    FORBID_TAGS: ['style', 'link'],
    ADD_TAGS: [...KATEX_TAGS, 'img'],
    ADD_ATTR: [...KATEX_ATTRS, 'target', 'rel', 'src', 'alt', 'loading', 'class'],
  })))
}

function clearSelection(): void {
  selectionMenu.value?.dismiss()
}

function quoteSelection(text: string): void {
  const input = chatInput.value
  if (!input || input.disabled || input.readOnly) return
  const quote = insertQuote(inputText.value, text)
  inputText.value = quote.text
  void nextTick(() => {
    input.focus({ preventScroll: true })
    input.setSelectionRange(quote.caret, quote.caret)
    autoResize()
  })
}

// Focus on entry (including cached/split panes), not on subsequent draft edits.
watch(() => !activeSessionId.value && paneActive.value && (props.keyboardActive && conversationFocused.value)
  && chatRouteActive.value && composerVisible.value, async available => {
  if (!available) return
  await nextTick()
  const input = chatInput.value
  if (!input || input.disabled || input.readOnly || !input.getClientRects().length) return
  if (document.querySelector('[role="dialog"], .composer-popover-backdrop')) return
  input.focus({ preventScroll: true })
}, { immediate: true, flush: 'post' })
function handleTypingFocus(e: KeyboardEvent): void {
  if (!props.visible || !conversationDocumentVisible.value || !(props.keyboardActive && conversationFocused.value) || !(editorGroups ? chatInput.value?.getClientRects().length : paneRoot.value?.getClientRects().length) || diagnosisOpen.value || !isComposerFocusKey(e)) return
  const input = chatInput.value
  if (!input) return
  const editable = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="searchbox"], [role="combobox"], [role="spinbutton"], [role="slider"], [role="listbox"], .workbench-explorer'
  const editing = [e.target, document.activeElement].some(target => target instanceof Element && !!target.closest(editable))
  const overlayOpen = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"], [role="menu"], .folder-dialog-backdrop, .folder-menu-backdrop, .composer-popover-backdrop, .workbench-explorer.drawer'))
    .some(element => element.getClientRects().length > 0
      && (!element.classList.contains('hover-info-popup') || element.contains(document.activeElement)))
  if (!canRedirectComposerKey(e, {
    available: chatRouteActive.value && (canStartTurn.value || canReplyToMember.value)
      && !input.disabled && !input.readOnly && !preparingSend.value && !pickingContext.value,
    editing,
    overlayOpen,
  })) return

  // Keep native editing/undo and IME text events; event.key is not necessarily committed text.
  input.focus({ preventScroll: true })
}

document.addEventListener('keydown', handleTypingFocus)
function updateQueueModifier(event: KeyboardEvent) { queueModifier.value = !desktop.value && canStartTurn.value && event.ctrlKey }
function clearQueueModifier() { queueModifier.value = false }
document.addEventListener('keydown', updateQueueModifier)
document.addEventListener('keyup', updateQueueModifier)
window.addEventListener('blur', clearQueueModifier)
watch(paneActive, active => { if (!active) clearQueueModifier() })
const onGlobalConfigChanged = (event: Event) => {
  const projectId = (event as CustomEvent<{ projectId?: string }>).detail?.projectId
  if (!projectId || projectId === props.projectId) {
    detailsRevision.value++
    void loadSessionList()
  }
}
window.addEventListener('shadow:config-changed', onGlobalConfigChanged)
onUnmounted(() => {
  disposed = true
  dockObserver?.disconnect()
  settingsRequest?.abort()
  sessionSelectionGeneration++
  leaveSubmission()
  historyRequest?.abort()
  document.removeEventListener('keydown', handleTypingFocus)
  document.removeEventListener('keydown', updateQueueModifier)
  document.removeEventListener('keyup', updateQueueModifier)
  window.removeEventListener('blur', clearQueueModifier)
  window.removeEventListener('shadow:config-changed', onGlobalConfigChanged)
  disconnectEventStream()
  clearPendingAttachments()
  for (const draft of inlineDraft.value?.composers ?? []) revokeChatAttachmentPreviews(draft.attachments)
  otioReferenceDraft.dispose()
  gltfReferenceDraft.dispose()
})

onMounted(async () => {
  const initialId = activeSessionId.value
  const generation = sessionSelectionGeneration
  await projectLease?.sessions.read()
  if (disposed) return
  mounted = true
  // A draft may have emitted prepared while the initial inventory was loading.
  // Selecting its new route/prop again would reset and abort that very send.
  if (initialId !== activeSessionId.value || generation !== sessionSelectionGeneration) return
  if (props.embedded) {
    await loadEmbeddedSession(props.sessionId ?? '')
    return
  }
  if (props.managed) {
    if (props.sessionId) {
      selectSession(props.sessionId, false)
    } else if (props.openRemote) {
      await nextTick()
      if (props.visible) await chooseRemoteExecution()
    }
    return
  }
  // Restore session from route param
  const routeSessionId = route.params.sessionId as string | undefined
  if (routeSessionId && allSessions.value.some(s => s.sessionId === routeSessionId)) {
    selectSession(routeSessionId, false)
  }
})
async function loadEmbeddedSession(id: string): Promise<void> {
  if (!allSessions.value.some(session => session.sessionId === id)) await projectLease?.read()
  if (disposed || props.sessionId !== id) return
  if (allSessions.value.some(session => session.sessionId === id)) selectSession(id, false)
  else {
    resetConversation()
    activeSessionId.value = id
    composerError.value = t('This child conversation is unavailable. Close it and refresh the conversation list.')
  }
}
watch(() => props.sessionId, id => {
  if (mounted && props.embedded && id && id !== activeSessionId.value) void loadEmbeddedSession(id)
})
// When the Project's single empty draft slot is reused with a different target
// folder or remote picker request, update the unsent draft location in place.
watch(() => [props.draftRevision, props.initialFolder, props.openRemote] as const, async ([revision, folder, openRemote], previous) => {
  if (!mounted || !props.managed || activeSessionId.value || revision === previous?.[0]) return
  if (draftFolder.value?.id !== folder?.id || draftFolder.value !== folder || draftRemote.value) {
    draftFolder.value = folder
    draft.value = createFolderChatDraft(foldersClient, folder)
    composerError.value = ''
    restoreDraftSettings()
  }
  if (openRemote) {
    await nextTick()
    if (!disposed && props.visible && !activeSessionId.value) await chooseRemoteExecution()
  }
})
watch(paneActive, visible => {
  if (!mounted) return
  if (visible) {
    // A running request can retain the same subscription across deactivation.
    // No new open/ACK will arrive to drain events accumulated while hidden.
    if (!isDirectChat.value) drainSocketHistory()
    else if (!viewingPhysicalId.value) {
      connectEventStream(activeSessionId.value.replace('web:', ''))
      if (!sendRequest) refreshDirectHistory()
    }
  } else {
    if (!wantsLiveChat()) closeEventStream()
    if (isDirectChat.value && !viewingPhysicalId.value) {
      historyRequest?.abort()
      historyRequest = undefined
      loadingHistory.value = false
    }
  }
}, { flush: 'sync' })
watch(() => [wantsLiveChat(), activeSessionId.value, viewingPhysicalId.value, props.apiBase], () => {
  if (!mounted || disposed) return
  const id = activeSessionId.value
  if (wantsLiveChat() && id && !viewingPhysicalId.value) {
    connectEventStream(id.startsWith('web:') ? id.slice(4) : id, false, isDirectChat.value ? undefined : id)
  } else closeEventStream()
}, { flush: 'sync' })
watch(composerDock, element => {
  dockObserver?.disconnect()
  if (!element) return
  dockObserver = new ResizeObserver(() => {
    if (!props.visible || !composerVisible.value || !element.getClientRects().length) return
    dockHeight.value = element.getBoundingClientRect().height
    scrollToBottom()
  })
  dockObserver.observe(element)
}, { flush: 'post' })
const resendCandidate = computed(() => resendableUserMessage(messages.value))
const canResend = computed(() => !desktop.value && !lastTurnRealtime.value && canStartTurn.value && !requestBusy.value && !currentRecovery.value && !!resendCandidate.value && !resendCandidate.value.imageFailure)
const canRetryDelivery = computed(() => !desktop.value && canStartTurn.value && !props.inspection && !viewingPhysicalId.value
  && !requestBusy.value && !submissionBusy.value && !currentRecovery.value && !providerNotice.value && !answeringQuestion.value)

function retryDelivery(row: ChatMsg) {
  if (row.realtime || !canRetryDelivery.value) return
  const failedDelivery = messages.value.find(message => message.delivery === 'failed' && timelineKey(message) === timelineKey(row))
  if (failedDelivery) return sendMessage(undefined, { failedDelivery })
}
const historyMarkers = computed(() => messageHistoryMarkers(messages.value))

function resendLastMessage() {
  const message = resendCandidate.value
  if (!message) return
  if (message.delivery === 'failed') return retryDelivery(message)
  if (!canResend.value) return
  void sendMessage(undefined, { retry: true, retryContent: message.content, retryMedia: message.media })
}
</script>

<style scoped>
.desktop-mode { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-bottom: 6px; font-size: 12px; color: var(--c-text-secondary); overflow-wrap: anywhere; }
.desktop-mode.enabled { color: var(--c-warn); }
.desktop-toggle { max-width: 100%; white-space: normal; }
.saved-preview { color: var(--c-text-body); font-size: .8rem; line-height: 1.5; }
.saved-preview p, .saved-preview header { color: var(--c-text-muted); font-size: 12px; }
.saved-preview p { position: sticky; top: 0; padding-block: 6px; background: var(--c-bg); }
.saved-preview article { padding: 8px 12px; margin-block: 8px; background: var(--c-bg-card); }
.saved-preview article div { white-space: pre-wrap; overflow-wrap: anywhere; }
.chat-workspace {
  position: relative;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  flex: 1;
  min-width: 0;
  min-height: 0;
  height: 100%;
}
.chat-messages > .channel-group-context { width: calc(100% - 40px); max-width: var(--conversation-max-width); margin: 0 auto; }
.chat-panel { position: relative; display: flex; flex: 1; flex-direction: column; min-height: 0; min-width: 0; }
.conversation-heading-row { display: flex; align-items: center; flex-shrink: 0; min-width: 0; }
.conversation-heading-row > :deep(.session-heading) { flex: 1; }
.conversation-heading-row > :deep(.segment-nav) { margin-left: auto; }
@media (max-width: 700px) {
  .conversation-heading-row:has(.segment-nav) :deep(.heading-folder),
  .conversation-heading-row:has(.segment-nav) :deep(.heading-separator) { display: none; }
  .conversation-heading-row:has(.segment-nav) :deep(.heading-name) { max-width: none; }
}
.conversation-dock { position: absolute; inset: auto 0 0; display: flex; flex-direction: column; pointer-events: none; z-index: 3; }
.conversation-dock:not(.in-flow):has(> .chat-composer)::before {
  content: '';
  position: absolute;
  inset: -16px 0 0;
  z-index: -1;
  pointer-events: none;
  background: linear-gradient(
    to bottom,
    transparent 0,
    color-mix(in srgb, var(--c-bg) 10%, transparent) 32px,
    color-mix(in srgb, var(--c-bg) 50%, transparent) 80px,
    color-mix(in srgb, var(--c-bg) 90%, transparent) 128px,
    var(--c-bg) 160px
  );
}
.conversation-dock > * { pointer-events: auto; }
.chat-composer.member-footer { box-sizing: border-box; display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; padding: 6px 10px; border: 1px solid var(--c-border); background: var(--c-bg-card); color: var(--c-text-secondary); font-size: 12px; line-height: 1.5; }
.member-footer > span { margin-inline-end: auto; }
.member-footer .composer-error { flex-basis: 100%; }
.member-footer:has(+ .chat-composer) { margin-bottom: 0; }
.member-footer .btn { display: inline-flex; align-items: center; gap: 6px; min-height: 32px; }
.member-footer .btn:focus-visible { outline: 2px solid var(--c-blue); outline-offset: 2px; }
@media (max-width: 600px), (pointer: coarse) { .member-footer .btn { min-height: 44px; } }
.conversation-dock > .session-status-row:last-child { margin-bottom: 16px; }
.conversation-dock.in-flow { position: static; flex: 0 0 auto; }
.channel-conversation-settings { box-sizing: border-box; width: calc(100% - 40px); max-width: var(--conversation-max-width); margin: 8px auto 16px; padding: 8px 10px; border: 1px solid var(--c-border); border-radius: var(--radius-control); background: var(--c-bg-card); }
.channel-settings-row { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; min-width: 0; }
.channel-settings-scope, .channel-settings-note { color: var(--c-text-secondary); font-size: 12px; line-height: 1.5; }
.channel-settings-note { margin: 4px 9px; }
.channel-conversation-settings :deep(.composer-control) { min-height: 44px; }
.mobile-chat .channel-conversation-settings { width: calc(100% - 24px); }
.chat-workspace.is-embedded { display: flex; width: 100%; }
.chat-workspace.is-managed { grid-template-columns: minmax(0, 1fr); }
.is-embedded :deep(.session-heading) { padding: 4px 8px; }
.chat-panel.is-draft { flex: 0 0 auto; }
.draft-io { display: flex; flex-direction: column; align-items: center; gap: 8px; margin-top: 18px; }
.chat-history { position: relative; display: flex; flex: 1; min-height: 0; min-width: 0; container-type: inline-size; }
.history-virtualizer { margin-bottom: -0.5rem; }
.chat-message-entry {
  padding-bottom: 0.5rem;
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  min-width: 0;
  flex-shrink: 0;
}
.conversation-find, .conversation-actions { display: grid; place-items: center; flex: 0 0 32px; width: 32px; height: 32px; margin-left: auto; padding: 0; border: 0; background: transparent; color: var(--c-text-secondary); cursor: pointer; }
.conversation-actions { display: inline-flex; align-items: center; justify-content: center; gap: 6px; flex-basis: auto; width: auto; padding: 0 8px; margin-left: auto; font: inherit; font-size: 13px; }
.actions-running-chip { display: inline-flex; align-items: center; justify-content: center; min-width: 18px; height: 18px; padding: 0 5px; border-radius: 999px; background: var(--c-primary-bg); color: var(--c-text-on-primary); font-size: 11px; font-weight: 600; line-height: 1; font-variant-numeric: tabular-nums; }
.conversation-find { margin-left: 0; }
.conversation-find:hover, .conversation-actions:hover { background: var(--c-bg-muted); color: var(--c-text); }
.conversation-find:focus-visible, .conversation-actions:focus-visible { outline: 2px solid var(--c-blue); outline-offset: 2px; }
/* The timeline is a programmatic focus target, not a control. Keep the
   browser's default focus ring from framing the entire conversation canvas. */
.chat-messages:focus { outline: none; }
.chat-messages { position: relative; flex: 1; min-height: 0; min-width: 0; overflow-y: auto; scrollbar-gutter: stable both-edges; scroll-padding-bottom: calc(var(--composer-height, 0px) + 16px); overflow-wrap: anywhere; overscroll-behavior: contain; }
.session-status-row { --session-status-chip-height: 32px; display: flex; flex: 0 0 auto; flex-wrap: wrap; align-items: center; gap: 0 8px; width: calc(100% - 40px); max-width: var(--conversation-max-width); min-width: 0; margin: 0 auto; }
.chat-working { display: inline-flex; flex: 0 1 auto; align-items: center; gap: 8px; box-sizing: border-box; min-width: 0; max-width: min(240px, 100%); min-height: var(--session-status-chip-height, 32px); margin: 8px 0 0 auto; padding: 5px 10px; font-size: 12px; line-height: 20px; border: 1px solid var(--c-chat-border); border-radius: var(--radius-control); background: var(--c-chat-action-bg); color: var(--c-text-secondary); }
/* Match the adjacent disclosure target, including narrow/coarse-pointer density. */
@media (max-width: 700px), (pointer: coarse) {
  .session-status-row { --session-status-chip-height: 44px; }
}
.chat-working.has-subagents { flex: 1 1 0; max-width: 100%; }
.subagent-status-label { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
.subagent-status-detail { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
.working-status-divider { color: var(--c-text-muted); }
.chat-working.waiting { border-color: var(--c-warn); background: var(--c-warn-bg); color: var(--c-warn); }
.chat-working-detail { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--c-text-secondary); font-size: 12px; }
.session-status-row:has(.session-work-controls:not([style*="display: none"])) .chat-working-detail { display: none; }
.execution-summary { flex-wrap: wrap; border-color: var(--c-border); background: var(--c-bg-soft); }
.session-status-row .execution-summary .chat-working-detail { display: block; }
.execution-summary .chat-working-detail { display: block; white-space: normal; overflow-wrap: anywhere; }
.chat-working :deep(.session-activity) { flex: 0 1 auto; min-width: 0; }
.chat-working :deep(.activity-label) { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chat-working :deep(.activity-symbol) { flex: 0 0 16px; }
.chat-working :deep(.working-wave) { flex: 0 0 auto; }
.resume-bar { display: flex; align-items: center; gap: 16px; padding: 12px 14px; margin-bottom: 10px; border: 1px solid var(--c-border-hover); border-radius: var(--radius-surface); background: var(--c-bg); color: var(--c-text); }
.resume-bar p { margin: 4px 0 0; font-size: 12px; line-height: 1.45; }
.resume-bar { flex-wrap: wrap; }
.resume-bar > div { flex: 1; min-width: min(100%, 240px); overflow-wrap: anywhere; }
.resume-bar.provider-failure { border-color: var(--c-error); }
.provider-retry-details { margin-top: 6px; font-size: 12px; line-height: 1.5; color: var(--c-text-secondary); }
.provider-retry-details summary { display: list-item; align-content: center; min-height: 44px; cursor: pointer; color: var(--c-text); }
.provider-retry-details summary:focus-visible { outline: 2px solid var(--c-blue); outline-offset: 2px; }
.provider-retry-details ul { margin: 0; padding: 0 0 0 20px; max-height: 220px; overflow-y: auto; }
.provider-retry-details li + li { margin-top: 6px; }
.provider-settings-button { margin-top: 8px; padding: 6px 10px; min-height: 36px; border: 1px solid var(--c-border); border-radius: var(--radius-control); background: var(--c-bg-soft); color: var(--c-text); cursor: pointer; }
.provider-settings-button:focus-visible { outline: 2px solid var(--c-blue); outline-offset: 2px; }
.resume-confirm { display: flex; align-items: flex-start; gap: 8px; margin-top: 10px; font-size: 12px; line-height: 1.5; }
.resume-confirm input { flex-shrink: 0; margin-top: 3px; accent-color: var(--c-primary-bg); }
.resume-button { display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0; min-height: 36px; padding: 8px 12px; border: 0; border-radius: var(--radius-control); background: var(--c-primary-bg); color: var(--c-text-on-primary); cursor: pointer; }
.resume-button:disabled { opacity: .5; cursor: not-allowed; }
.resume-button:focus-visible { outline: 2px solid var(--c-blue); outline-offset: 2px; }
.gltf-reference-context { max-height: min(9rem, 24dvh); overflow-y: auto; padding-top: 4px; }
.gltf-reference-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.gltf-reference-label:focus-visible { outline: 2px solid var(--c-blue); outline-offset: 2px; }
.prose :deep([data-image-preview]) { cursor: zoom-in; }
.prose :deep([data-image-preview]:focus-visible) { outline: 2px solid var(--c-blue); outline-offset: 2px; }
.context-action { display: flex; align-items: center; gap: 10px; width: 100%; padding: 10px; border: 0; border-radius: var(--radius-control); background: transparent; color: var(--c-text); font: inherit; font-size: 13px; text-align: left; cursor: pointer; }
.context-action:hover { background: var(--c-bg-muted); }
.context-action:disabled { opacity: .5; cursor: not-allowed; }
.mobile-sessions-toggle { display: none; }
.mobile-sidebar-backdrop { display: none; }
@media (max-width: 700px) {
  .chat-workspace { grid-template-columns: minmax(0, 1fr); }
  .chat-workspace:not(.is-embedded):not(.is-managed) > :deep(.file-workbench) { --workbench-top-offset: 36px; padding-top: var(--workbench-top-offset); box-sizing: border-box; }
  .sessions-sidebar { display: none; position: absolute; inset: 36px auto 0 0; width: min(280px, 82%); z-index: 12; box-shadow: 8px 0 24px var(--c-shadow-soft); }
  .mobile-sessions-open .sessions-sidebar { display: flex; }
  .mobile-sidebar-backdrop { display: block; position: absolute; inset: 36px 0 0; z-index: 11; border: 0; background: rgb(0 0 0 / 25%); }
  .mobile-sessions-toggle { display: block; position: absolute; top: 6px; left: 8px; z-index: 13; }
  .session-status-row { width: calc(100% - 24px); }
  .chat-working-detail { display: none; }
}
.retry-row {
  margin-top: 0.5rem;
}

.ask-options {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  margin-block: 0.9rem 0.35rem;
}

.ask-option {
  max-width: 100%;
  text-align: start;
  white-space: normal;
  padding: 0.35rem 0.7rem;
  border: 1px solid var(--c-border);
  border-radius: var(--radius-control);
  background: color-mix(in srgb, var(--c-bg-card) 72%, transparent);
  backdrop-filter: blur(10px) saturate(1.15);
  -webkit-backdrop-filter: blur(10px) saturate(1.15);
  color: var(--c-text);
  font-size: 0.75rem;
  font-weight: 500;
  line-height: 1.4;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}

.ask-option:hover:not(:disabled) {
  background: color-mix(in srgb, var(--c-bg-hover) 82%, transparent);
  border-color: var(--c-border-hover, var(--c-border));
}

.ask-option:active:not(:disabled) {
  background: color-mix(in srgb, var(--c-bg-muted) 88%, transparent);
}

.ask-option:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.retry-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
}

.btn {
  border: 1px solid var(--c-border);
  background: var(--c-primary-bg);
  color: var(--c-text-on-primary);
  padding: 0.35rem 0.7rem;
  border-radius: var(--radius-control);
  font-size: 0.75rem;
  font-weight: 500;
  cursor: pointer;
  transition: transform 0.2s cubic-bezier(0.34, 1.56, 0.64, 1), box-shadow 0.2s ease, background 0.15s ease;
}

.btn:hover:not(:disabled) {
  background: var(--c-primary-bg-hover);
  transform: translateY(-1px) scale(1.03);
  box-shadow: 0 4px 12px var(--c-shadow);
}

.btn:active:not(:disabled) {
  transform: translateY(0) scale(0.98);
  box-shadow: none;
  transition-duration: 0.08s;
}

.btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.btn-sm {
  padding: 0.25rem 0.5rem;
  font-size: 0.7rem;
}

/* ── Chat media ──────────────────────────────────────────── */

/* ── Chat messages ──────────────────────────────────────────── */

.chat-message-list {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  --ai-surface-width: 100%;
  /* Fill the scrollport, leaving modest gutters even in a fullscreen pane. */
  width: auto;
  min-width: 0;
  max-width: none;
  margin-inline: 24px;
}

@container (min-width: 800px) {
  .chat-message-list { --ai-surface-width: 90%; }
}

.chat-message-list :deep(.prose) {
  min-width: 0;
  max-width: none;
}

.mobile-chat { --conversation-item-max-width: 100%; }
.mobile-chat .chat-messages { scrollbar-gutter: auto; }
.mobile-chat .chat-message-list { width: auto; margin-inline: max(8px, var(--safe-area-inset-left, env(safe-area-inset-left, 0px))) max(8px, var(--safe-area-inset-right, env(safe-area-inset-right, 0px))); }
.mobile-chat .chat-bubble { box-sizing: border-box; max-width: 100%; }
.mobile-chat .chat-user { max-width: 92%; }
.mobile-history summary { min-height: 44px; box-sizing: border-box; padding: 12px 10px; font-size: 14px; cursor: pointer; }
.mobile-history summary:focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px; }
.mobile-message-settings { display: flex; flex-direction: column; padding-top: 8px; border-top: 1px solid var(--c-border); }
.mobile-composer-note { margin: 4px 0; color: var(--c-text-secondary); font-size: 12px; line-height: 1.5; }
.mobile-message-settings :deep(.composer-control), .mobile-message-settings .context-action { width: 100%; min-height: 44px; justify-content: flex-start; font-size: 14px; }
.conversation-empty { color: var(--c-text-secondary); font-size: 14px; user-select: none; }

.chat-message-list > :deep(:is(.chat-assistant, .system-event, .input-question, .compaction-summary, .tool-activity, .execution-card, .message-action, .history-disclosure)) {
  min-width: 0;
  width: var(--ai-surface-width);
  max-width: var(--ai-surface-width);
  box-sizing: border-box;
  align-self: flex-start;
}
.chat-message-entry > :deep(:is(.chat-assistant, .system-event, .input-question, .compaction-summary, .tool-activity, .execution-card, .message-action, .history-disclosure)) {
  min-width: 0;
  width: var(--ai-surface-width);
  max-width: var(--ai-surface-width);
  box-sizing: border-box;
  align-self: flex-start;
}

.system-event, .compaction-summary, .execution-card {
  width: 100%;
}

.chat-bubble {
  max-width: 80%;
  padding: 0.5rem 0.75rem;
  border-radius: var(--radius-surface);
  font-size: 0.8rem;
  line-height: 1.5;
  border: 1px solid var(--c-chat-border);
}

.automation-bubble.chat-user { --automation-bubble-bg: var(--c-chat-user-bg); }
.automation-bubble.chat-assistant { --automation-bubble-bg: var(--c-chat-assistant-bg); }

.chat-user {
  box-sizing: border-box;
  max-width: min(860px, 80%);
  align-self: flex-end;
  background: var(--c-chat-user-bg);
  color: var(--c-text);
  border-color: var(--c-selection-border);
}

.chat-user:is(.chat-delivery-sending, .chat-delivery-queue, .chat-delivery-steer) {
  border-style: dashed;
  border-color: var(--c-info);
}
.chat-user.chat-delivery-failed { border-color: var(--c-error); background: var(--c-error-bg); }
.chat-user.chat-delivery-unconfirmed { border-style: dashed; border-color: var(--c-warn); background: var(--c-warn-bg); }
.chat-delivery-label { color: var(--c-text-secondary); font-size: 12px; }
.send-now {
  min-height: 32px;
  padding: 5px 10px;
  border: 1px solid var(--c-border);
  background: var(--c-bg-card);
  color: var(--c-primary);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.send-now:hover:not(:disabled) { background: var(--c-bg-muted); }
.send-now:disabled { opacity: 0.6; cursor: default; }
@media (max-width: 768px), (pointer: coarse) {
  .send-now { min-height: 44px; }
}
.chat-delivery-failed .chat-delivery-label { color: var(--c-error); }
.chat-delivery-unconfirmed .chat-delivery-label { color: var(--c-warn); }

.chat-assistant {
  box-sizing: border-box;
  width: 100%;
  max-width: 100%;
  align-self: flex-start;
  background: var(--c-chat-assistant-bg);
  color: var(--c-text);
}

.chat-session { width: var(--ai-surface-width); max-width: var(--ai-surface-width); box-sizing: border-box; align-self: flex-start; }

/* ── Segment navigation bar ──────────────────────────────── */

.unlinked-executions { margin: 8px 0 16px; color: var(--c-text-secondary); font-size: 12px; }
.unlinked-decisions { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.decision-history-note { margin: 0; color: var(--c-text-secondary); font-size: 12px; }
.unlinked-executions summary { cursor: pointer; }
.unlinked-executions summary:focus-visible { outline: 2px solid var(--c-blue); outline-offset: 2px; }
.timeline-older { text-align: center; color: var(--c-text-muted); font-size: 12px; }
.timeline-older button { min-height: 40px; padding: 8px; border: 0; background: transparent; color: var(--c-text-secondary); cursor: pointer; font: inherit; }
.timeline-older button:hover:not(:disabled) { color: var(--c-text); background: var(--c-bg-soft); }
.timeline-older button:disabled { cursor: default; }
.timeline-limit { margin: 8px auto 16px; max-width: 65ch; line-height: 1.5; }
.timeline-latest-anchor { position: absolute; bottom: calc(var(--composer-height, 0px) + 12px); right: 64px; z-index: 2; }
.timeline-latest { display: grid; place-items: center; width: 36px; height: 36px; padding: 0; border: 1px solid var(--c-border); background: var(--c-bg-card); color: var(--c-text-secondary); cursor: pointer; }
.timeline-latest > span { width: 16px; height: 16px; }
.timeline-latest:hover { background: var(--c-bg-muted); color: var(--c-text); }
.unread-divider { display: flex; align-items: center; gap: 10px; margin-block: 6px; color: var(--c-info); font-size: 12px; font-weight: 500; }
.unread-divider::before, .unread-divider::after { content: ''; flex: 1; border-top: 1px solid var(--c-selection-border); }
.timeline-latest.has-unread { display: flex; align-items: center; gap: 6px; width: auto; padding-inline: 10px; background: var(--c-bg-card); color: var(--c-primary); border-color: var(--c-selection-border); font-size: 13px; font-variant-numeric: tabular-nums; }
.timeline-latest.has-unread:hover { background: var(--c-selection-bg); color: var(--c-primary-hover); }
.timeline-latest:focus-visible, .timeline-older button:focus-visible { outline: 2px solid var(--c-blue); outline-offset: 2px; }
@container (max-width: 700px) { .timeline-latest-anchor { right: 12px; } .has-history-rail .timeline-latest-anchor { right: 40px; } .timeline-latest { width: 44px; height: 44px; } .timeline-older button { min-height: 44px; } }
@media (pointer: coarse) { .timeline-latest { width: 44px; height: 44px; } .timeline-older button { min-height: 44px; } }
/* The measured virtual window owns anchor correction, not browser heuristics. */
.chat-messages { overflow-anchor: none; }
/* Virtua measures the content box. Keep composer clearance in the flow so
   even narrow panes expose the full scrollport to its range calculation. */
.chat-messages::before, .chat-messages::after { content: ''; display: block; }
.chat-messages::before { height: 12px; }
.chat-messages::after { height: calc(var(--composer-height, 0px) + 16px); }
.history-disclosure { width: 100%; margin: 0; }
.history-disclosure > summary { display: flex; align-items: center; gap: 8px; min-height: 40px; padding: 8px; box-sizing: border-box; list-style: none; font-size: 12px; line-height: 20px; font-weight: 500; }
.history-disclosure > summary::-webkit-details-marker { display: none; }
.history-disclosure > summary:hover { background: var(--c-bg-soft); color: var(--c-text); }
.history-chevron { flex: 0 0 14px; width: 14px; height: 14px; }
.history-disclosure[open] > summary .history-chevron { transform: rotate(90deg); }
.history-count { color: var(--c-text-muted); font-variant-numeric: tabular-nums; font-weight: 400; }
.history-executions { margin: 0 8px 12px 15px; padding: 0 0 0 14px; border-left: 1px solid var(--c-border); }
.history-executions > p { margin: 0; padding: 4px 0 8px; font-size: 12px; line-height: 1.6; }
.history-executions ul { list-style: none; margin: 0; padding: 0; }
.history-executions li + li { border-top: 1px solid var(--c-border-soft); }
.history-execution { display: flex; align-items: center; gap: 12px; width: 100%; min-height: 40px; padding: 9px 8px; border: 0; border-radius: var(--radius-control); background: transparent; color: var(--c-text); font: inherit; font-size: 13px; line-height: 1.6; text-align: left; cursor: pointer; }
.history-execution-label { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.history-execution > .i-lucide-arrow-up-right { flex: 0 0 14px; width: 14px; height: 14px; color: var(--c-text-secondary); }
.history-execution:hover { background: var(--c-bg-muted); }
.history-execution:focus-visible { outline: 2px solid var(--c-blue); outline-offset: -2px; }
@media (pointer: coarse) {
  .history-disclosure > summary, .history-execution { min-height: 44px; }
}

.team-report-status { display: flex; align-items: center; gap: 6px; color: var(--c-text-secondary); font-size: 12px; line-height: 20px; margin-bottom: 4px; }
.team-report-status[data-status="passed"] { color: var(--c-success); }
.team-report-status[data-status="failed"], .team-report-status[data-status="blocked"] { color: var(--c-error); }
.team-report-status[data-status="changes"] { color: var(--c-warn); }
.chat-sender {
  font-size: 0.7rem;
  font-weight: 600;
  color: var(--c-text-secondary);
  margin-bottom: 0.25rem;
  overflow-wrap: anywhere;
}

.chat-content {
  word-break: break-word;
}

.chat-content :deep(> :first-child) {
  margin-top: 0;
}

.chat-content :deep(> :last-child) {
  margin-bottom: 0;
}

.chat-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.3rem 0.65rem;
  margin-top: 0.4rem;
}

.chat-footer .usage-info {
  margin-top: 0;
}

.chat-footer-actions {
  display: flex;
  align-items: center;
  gap: 0.65rem;
  margin-left: auto;
}

.chat-footer-actions :deep(.message-time) {
  margin-left: 0;
}

.chat-content :deep(pre) {
  background: var(--c-bg-soft);
  color: var(--c-text);
  border-radius: var(--radius-control);
  padding: 0.6rem 0.75rem;
  overflow-x: auto;
  font-size: 0.75rem;
  line-height: 1.5;
  margin: 0.4rem 0;
}

.chat-user .chat-content :deep(pre) {
  background: var(--c-bg-muted);
  color: var(--c-text);
}

.chat-content :deep(code) {
  font-family: 'IBM Plex Mono', ui-monospace, monospace;
  font-size: 0.8em;
}

.chat-content :deep(:not(pre) > code) {
  background: var(--c-bg-muted);
  padding: 0.1em 0.3em;
  border-radius: var(--radius-sm);
}

.chat-content :deep(pre code) {
  background: none;
  padding: 0;
  font-size: 0.8rem;
}

/* ── Usage badges ─────────────────────────────────────────── */

.usage-info {
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem;
  margin-top: 0.35rem;
  user-select: none;
}

.usage-badge {
  font-size: 0.55rem;
  font-weight: 500;
  letter-spacing: 0.03em;
  border-radius: var(--radius-sm);
  padding: 0.1em 0.4em;
  background: var(--c-bg-muted);
  color: var(--c-text-secondary, var(--c-text-body));
  white-space: nowrap;
}

.usage-cost {
  display: inline-flex;
  align-items: center;
  gap: 0.35em;
}

.usage-cost > [aria-hidden="true"] { flex-shrink: 0; }

.usage-badge.total {
  background: var(--c-bg-muted);
  color: var(--c-text-body);
  font-weight: 600;
}

.usage-delta {
  color: var(--c-text-secondary, var(--c-text-body));
  opacity: 0.7;
  font-weight: 400;
}

.resend-bar {
  display: flex;
  justify-content: center;
  padding: 8px 0;
}

.resend-btn {
  background: transparent;
  border: 1px solid #666;
  color: inherit;
  padding: 6px 16px;
  border-radius: var(--radius-control);
  cursor: pointer;
  font-size: 0.85rem;
}

.resend-btn:hover {
  background: rgba(255, 255, 255, 0.1);
  border-color: #aaa;
}
</style>
<style scoped src="./composer-chips.css"></style>
<style scoped src="./chat-composer.css"></style>
