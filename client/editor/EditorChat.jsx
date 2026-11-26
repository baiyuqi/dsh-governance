// 编辑器右侧嵌入式聊天面板：复用 dsh 自带的 conversation.content 工厂（embedded 变体），
// 不抄聊天页面代码，只做接线（renderFactorySlot + 固定 chat view）。
import { Fragment } from 'react';

function FixedChatConversationView(props) {
  return <Fragment>{props.renderSlot('conversation.session', { view: 'chat' })}</Fragment>;
}

// 复制 dsh-client-ui-subagent 的 ConversationSlotPanel，但强制 active（不显示 hero 工作空间选择器）：
// 编辑器助手直接进对话，选工作空间会触发 workspaceNavigation.openWorkspace 导航、把编辑器顶掉。
export function EditorChatPanel({ renderFactorySlot }) {
  return renderFactorySlot(
    'conversation.content',
    { variant: 'embedded', phase: 'active', hero: false },
    { slots: { views: FixedChatConversationView } },
  );
}
