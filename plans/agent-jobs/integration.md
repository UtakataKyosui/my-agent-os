# Cloudflare OS に4職種ジョブを組み込む実装マップ

対象は `cloudflare/cloudflare-os` の `4ba095050216b109f223a0929e1e728b41c45e62`。ルートと Workshop 両 UI、バックエンド、MCP Shared、Gatekeeper Kit、Context のガイドに従う。ルートのガイドでは、通常の本番ルーターは `workshop-frontend` を配信し、バックエンドがページを配信する構成では実験版を選べる。初期の UI 挿入先は通常版とし、実験版の送信経路も以下に示す。根拠と役割定義は [AEL 公式例](https://github.com/0xff-ai/ael#example)、[4職種の要件](README.md)、[AEL 契約](../../.ael/system.k)。

## 実装済みの経路と制限

以下の実装を優先し、後段の設計案は差分の検討に使う。

- 標準 Workshop の JobDialog は listJobDefinitions、getJobDefinition、listJobConnections で選択肢を取得する。proposeJob で確定した範囲を確認し、approveJob がダイジェストを照合する。専用の startJob が新規チャット作成と権限の紐付けをまとめて行う。
- Skill の指示は開始メッセージに展開する。MCP は ApprovalQueue.checkJobOperation で送信前に判定し、保留操作は適用前に再検査する。旧キューとの混在を避けるため Overseer を先に更新する。
- JobChatBar から失効と引き継ぎを行う。失効した保留操作は適用できないが、保留表示が残る。引き継ぐのは成果物の参照だけで、次の担当は改めて承認を受ける。
- ツール名と対象は手入力で、対象規則はサービスごとに一件。カタログの版やスキーマの固定、Pencil の接続先の真正性確認、gadget フック経由の制限は今後の検証対象。これらの経路も含めた隔離は保証しない。

## ジョブごとの入出力

職種は以下の代表ジョブを選ぶための情報。ジョブの実効権限はサーバーが解決する。GitHub・Notion・Pencil はサービス名、表の操作は許可カテゴリ。接続された環境で実在する操作、スキーマ、対象の識別方法を照合して許可表に登録する。

| 職種 ID | ジョブの許可候補 | 成果物 |
| --- | --- | --- |
| `requirements` 要件定義 | 関連 GitHub Issue・PR・リポジトリ、Notion 資料の読取 | 根拠、前提、未決事項、受入条件 |
| `implementation` 実装 | 関連 GitHub・承認済み Notion 仕様の読取、承認済み作業範囲への変更 | 差分、検証結果 |
| `review` レビュー | GitHub の Issue・PR・差分、Notion の受入条件の読取 | 重大度付き所見、根拠、受入判定 |
| `design` デザイナー | 関連 GitHub・Notion・Pencil 文書の読取。Pencil の案作成・更新には対象と操作の個別承認が必要 | 画面構成、状態、操作、アクセシビリティ |

Skill 候補は役割定義を採用する。たとえばレビューの `diff-review`、`test-coverage` は実環境で文書を確認してから Job ID に結びつける。欠けている必須 Skill や対象を検証できない接続は、理由付きのブロックとして返す。GitHub と Notion にはそれぞれネイティブ Gatekeeper がある。ネイティブの RPC メソッドと MCP の実ツールはそれぞれの接続で照合する。Pencil 専用の Gatekeeper や接続済み Pencil サーバーはこの調査で確認できていない。

## 実コードと挿入点

| 境界 | 現行の実装 | フォークでの挿入点 |
| --- | --- | --- |
| 職種選択・送信 | `packages/workshop-frontend/src/ChatInterface.tsx` の `handleSend` が `overseer.newChat` / `sendChatMessage` を呼ぶ。実験版は `packages/workshop-frontend-experimental/src/chat/startConversation.ts` の `startConversation` と同ディレクトリ `ChatSession.ts` の `send`。 | 送信元で職種と作業対象を選び、サーバーが返した Job ID と許可内容を表示する。新規ジョブ専用の起動・承認 RPC を `packages/workshop-shared/src/api.ts` の `Overseer` に追加する案を採用。通常の `ChatMessageOptions` は本文に付随する情報に使う。Role ID、入力、接続名は要求として送る。Skill 本文、承認、実効許可はサーバー側で確定する。 |
| 起動・永続化・再開 | `packages/workshop-backend/src/overseer.ts` の `OverseerClientInterface.newChat` / `sendChatMessage` が `OverseerImpl` へ委譲。`newChat` はメタデータと初回メッセージを永続化して `startAgent` を呼ぶ。`startAgent` が保存する `ActiveAgentRecord` は `storage-schema/overseer-storage.ts`。再開は `#resumeAgent` と `resumeAgentAfterDecision`、明示的な再試行は `OverseerClientInterface.retryAgent`。 | RPC で呼出者・ワークスペース・Job ID を照合し、サーバーの定義で許可を解決。承認主体・時刻・期限、入力と成果物の要約またはハッシュ、Skill の実 ID と版、接続 ID・実ツール・操作・対象を固定する。初期実装は **1ジョブにつき1チャット**。初回チャット状態に承認版への参照を原子的に記録し、実行・再開はその参照を読む。`#runAgentTurnWithContext` の `runAgent` 呼出し前に再評価し、失効等はブロックする。追加入力・ステアで範囲を広げる場合は、`OverseerClientInterface.sendChatMessage` の `steerRunningTurn` 分岐前で新しい承認を要求する。 |
| Skill と資料 | `overseer.ts` の `#prepareChatMessage` は接続上の slash command を解決して `invokeSlashCommand` を呼ぶ。初回はチャット作成より前に実行される。`packages/gatekeeper-context/src/library-gatekeeper.ts` の `ContextGatekeeper.#invokeAgentSkillCommand` は文書を読み、`getAgentCatalog` はカタログを返す。`library-read.ts` の `LibraryReadSession.search` / `list` / `read` も利用できる。 | ジョブ専用の起動では、Skill 本文の取得より前に許可を確認する。カタログ表示、slash command、Context への直接読取の全経路を同じ文書 ID・版で絞る。承認済み Skill だけを取得する経路から始め、ジョブへ汎用 Library セッションを渡さない構成なら対象を限定しやすい。 |
| 接続と capability の供給 | `OverseerImpl.prepareChatBindings` は既定・ambient 接続などを組み立て、`agent.ts` の `runAgentPass` が履歴上の接続も処理する。送信時の `ChatMessageOptions.focus` や capsule でも binding を得られる。`overseer.ts` の `executeCodeMode` → `getEnvForAgent` → `startGatekeeperSession` → `openGatekeeperSession` が実行用セッションを渡す。 | 承認済み binding だけをモデルの候補にし、`getEnvForAgent` で実環境を絞り、`openGatekeeperSession` で接続 ID・実行 ID・承認版を再確認する。常設の `env.GIT`、Gadget、callback の値に含まれる stub、`webFetch` と `executeCodeMode` の outbound、`setGadgetBinding`、ファイル書込み経路も確認し、初期ジョブで制約を検証できない能力は供給・実行を拒否する。実装ジョブの書込みは許可された作業対象とパスに限定する。 |
| 接続の追加 | `overseer.ts` の `OverseerClientInterface.acceptConnectionRequest` は保留要求に `gatekeeperId` を記録し `resumeAgentAfterDecision` を呼ぶ。フロントの `features/chat/useDeferredConnectionAccept.ts` はこの RPC を呼ぶ。OAuth の `src/routes/connect.handoff.tsx` は接続完了の導線。 | `acceptConnectionRequest` で状態を更新する前に、実体の接続先と対象範囲を承認版に照合する。新しい許可が必要なら、その接続をジョブへ付与する前に差分の承認を取る。接続完了、チャットへの追加、個別操作の承認はそれぞれ既存経路で処理する。 |
| MCP カタログ・呼出し | `packages/gatekeeper-mcp/src/mcp.ts` と `packages/gatekeeper-mcp-portal/src/portal.ts` の `GatekeeperUserImpl.getGatekeeperClassFor` が接続スコープを作る。`packages/mcp-shared/src/facet.ts` の `McpFacetBase.findTool` は `scope.ts` の `scopeAllows` と実カタログを使う。`session.ts` の `McpSessionBase.listTools` は名前・スキーマの取得、`callTool` は実行入口。生成メソッドも `session-methods.ts` から `callTool` に委譲する。 | カーネルが発行するジョブに紐づく認可能力をセッションへ渡す。発見結果を許可済みに絞り、`callTool` のツール解決後、外部呼出し・保留操作生成の前に、接続・ツール・操作・引数のリソース範囲を検査する。対象を正規化できない引数、未知のツール、未承認のスキーマ変更を拒否する。既存 `tools.ts` の `catalogRevision` はツール名と注釈上の判定情報をハッシュするため、スキーマ版の固定には別途入力スキーマの指紋が必要。 |
| 観測・個別承認・適用 | `packages/mcp-shared/src/tools.ts` の `classifyTool` が分類する。`McpSessionBase.callTool` の read 分岐は上流を呼んだ後、結果を返す前に観測を認可する。その他は `ApprovalQueue.submitAction` に登録される。`OverseerClientInterface.approveAction` → `OverseerImpl.applyPendingAction` / `applyActionList` → `McpFacetBase.applyAction` → `action-store.ts` の `ActionStore.apply` が送信する。条件を満たす操作の自動承認経路もある。 | ジョブの読取チェックは **上流を呼ぶ前**。MCP サーバーの `readOnlyHint` は分類の入力とし、外部への変更可否は信頼できる操作マッピングで判定できるものに限る。書込みは Job ID・承認版・接続・実ツール・正規化した引数の指紋を保留操作に保持し、ジョブの外部書込みを `#autoApprovable` の対象から外す。通常の個別承認を経て、`applyActionList` の共通経路と MCP の最終送信直前で照合する。取消・失効後の適用を拒否し、送信済みか不明な書込みの再送は既存の `ActionStore.apply` の扱いを維持する。 |
| ネイティブ接続 | `packages/gatekeeper-github/src/github.ts` の `GitHubRepoSessionImpl`、`packages/gatekeeper-notion/src/notion.ts` の `NotionPageSessionImpl` / `NotionDatabaseSessionImpl` / `NotionWorkspaceSessionImpl` は各サービスの RPC 実装。 | 最初は認可済みの MCP 経路だけを職種ジョブに露出する案。ネイティブ接続を加えるなら、上流送信前に各 RPC メソッド・対象を同じジョブ許可で照合する。そこを通さないネイティブ binding はジョブの環境に供給しない。 |
| 成果物と引継ぎ | `Overseer.getChatHistory` はチャット履歴、`Overseer.listActions` は操作履歴を返す。`packages/workshop-backend/src/agent-tracing.ts` はターン・ツール・承認のトレースを担当する。 | Job ID、Role ID、状態（完了・ブロック・要確認）、依頼・範囲・前提、成果物参照、受入条件ごとの検証、未解決事項、使用した Skill ID・操作と監査参照を構造化して保存・表示する。次職種は新規ジョブとし、引継ぎで参照を受け取った資料への読取も次ジョブの許可で判定する。監査には識別子・時刻・結果・拒否理由を記録し、資格情報や本文は記録しない。 |

## 検証方法

1. **AEL の静的境界** — `ael check --strict --no-daemon` を実行し、`ael contract packages/workshop-frontend/src/ChatInterface.tsx` で所有コンポーネントと禁止先を確認する。検証結果と Lean の対象は [検証記録](README.md#検証記録) を参照。
2. **既存のテストを起点にする** — 環境を構築済みのフォークでは、MCP のカタログ・セッション・適用に `pnpm --filter @gadgets/mcp-shared test:run __tests__/facet.test.ts __tests__/session.test.ts __tests__/action-store.test.ts`、操作の自動承認・再開・接続に `pnpm --filter @gadgets/integration-tests test:run __tests__/auto-approval-policy.test.ts __tests__/workshop-chat-recovery.test.ts __tests__/workshop-connections.test.ts`。Skill の確認起点は `packages/gatekeeper-context/__tests__/agent-skill.test.ts`、`library-read.test.ts`。UI の起点は `packages/workshop-frontend/src/ChatInterface.agents.test.tsx` と `src/features/chat/useDeferredConnectionAccept.test.tsx`。これらの既存テストはジョブ専用制約の導入前の回帰確認に使う。
3. **新しいジョブ制約を検証する** — 起動前に不明 Job ID・未登録 Skill・期限切れ・別ワークスペースの承認が拒否されること。許可済みの読取は成功し、同じツールの対象外 ID、未知のツール、スキーマ変更、未許可の ambient/capsule/focus、直接の外部アクセスでは上流送信がゼロであること。ジョブの書込みは自動承認設定が有効でも保留となり、個別承認された引数で一度だけ適用されること。承認後の失効・取消・対象変更、別職種の承認、再試行や DO の復旧を経た適用では、保存した Job ID と承認版で判定が維持されること。
4. **実際の操作経路を検証する** — フォークの検証用環境で、Workshop RPC を使う `pnpm cf-os api` からチャット履歴、操作履歴、拒否を確認する。導入したジョブ RPC のコマンドはコード生成後に `pnpm cf-os api search "job"` で確認する。ブラウザでは職種切替で表示する候補が変わること、サーバーの承認内容・拒否理由が表示されることを確認する。上流への送信有無は検証用接続先の監査記録で照合する。AEL の静的 import 検査は、RPC 経由の認可、動的 binding、許可範囲、送信回数を検証しない。
