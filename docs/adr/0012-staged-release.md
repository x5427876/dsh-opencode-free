# 合併版本變更就準備發佈，由維護者在 npm 核准

**Status**: accepted, 2026-12-23.

發佈原本是手動清單：打包、打 tag、建 GitHub Release、在維護者電腦上 `npm publish`、再驗證。步驟固定，
只有「要不要公開」需要人判斷。npm 的 [staged publishing](https://docs.npmjs.com/staged-publishing)
讓 CI 先把套件送進待核准區，維護者用 2FA 核准後才公開。

## 決策

- main 的 `package.json` 出現 npm 沒有的版本時，`release.yml` 跑 check 與離線重播、打包一次、建 GitHub
  Release **草稿**，再用 `npm stage publish` 送出同一個 tarball。
- 送 npm 用 trusted publisher（OIDC），不存 npm token，也只開放 staging。持有 npm 身分的 job 不 checkout、
  不裝依賴，只執行 npm。
- **核准前沒有任何公開內容**：annotated tag 等 npm 已有該版本才推。退回時刪草稿即可，不留 tag。
- npm 不會通知 GitHub，而 OIDC 身分不能查詢 staged 版本，所以 `release-finish.yml` 每小時查一次公開的
  registry。有了就推 tag、公開 Release，再跑 `verify:release`，其中會比對 npm 的 integrity 與 Release 的 tarball。
- DSH 升版 PR 同時升插件 minor 版本，合併後就直接進入上述流程。其他變更用 `pnpm release:version` 決定版本。

## 取捨

- 核准後最久約一小時才公開 GitHub Release；要立即完成可手動執行 `release-finish.yml`。
- 合併到核准之間，main 的 README 已寫新版本，但 npm 還裝不到。手動發佈時也有這段時間。
- Release 說明由 commit 標題產生，核准前可以直接改草稿。
- 考慮過用一個 job 等核准，但 job 最長六小時，隔天才核准就會失敗。
- 考慮過 CI 直接 `npm publish`，但那樣合併就等於公開，少了最後一道人工確認。
- trusted publisher 綁定檔名 `release.yml`；新設定兩天內沒有成功發佈就會失效，要刪掉重設。
