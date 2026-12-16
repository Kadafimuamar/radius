// Static dependencies of the opening transcript. Keep composer and Markdown
// integrations out of this entry point.
export { ChatScrollableTranscript } from './shells/ChatScrollableTranscript'
export { SystemNoticeView } from './components/SystemNoticeView'
export { PlainSentMessage, SENT_BUBBLE_CLASS } from './UserMessage/PlainSentMessage'
export { ChatPageShell } from './shells/ChatPageShell'
export { AssistantParagraph, ASSISTANT_TEXT_CLASS } from './markdown/AssistantParagraph'
