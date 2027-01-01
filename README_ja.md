# minecraft-bedrock-education-mcp

[English README](README.md)

<a href="https://glama.ai/mcp/servers/Mming-Lab/minecraft-bedrock-education-mcp">
  <img width="380" height="200" src="https://glama.ai/mcp/servers/@Mming-Lab/minecraft-bedrock-mcp-server/badge" alt="Minecraft Bedrock Education MCP server" />
</a>

AIが Minecraft Education で建築する MCP サーバです。**建てる前に絵にして、まとめて1回で置いて、
実際に何が建ったかを読み返せます。**

| 建てる前の絵（`plan.preview`） | 同じ設計を置いたところ |
|---|---|
| <img src="assets/lighthouse-plan.png" alt="空に浮かぶ島の灯台と家と木を、正面から見た設計の絵" width="400"> | <img src="assets/lighthouse-built.jpg" alt="同じ灯台がゲームの中に建ったところ。赤と白の塔、木の家、木が1本" width="400"> |

5,579 ブロックを、1回の `build.batch` で計算して置いたものです。

> **v2 — 書き直しました。** 旧版は [`legacy/v1.0.0`](../../releases/tag/legacy/v1.0.0) タグに凍結してあり、今もビルドして動きます。

## 必要なもの

- **Minecraft Education 1.26 以降**、この MCP サーバと**同じPC**に。
  ゲームがサーバに接続する向きなので、同居している必要があります
- **Node 22 以降**
- 下記のパスは Windows 前提です（サーバ本体はOSを選びません）

Bedrock 版でも建築はできます。**読み取りにはアドオンが要り**、アドオンには Script API が要ります。

## 導入（3手順。真ん中が飛ばされます）

### 1. アドオンを入れる

1. [`mcp-bridge.mcpack`](https://github.com/Mming-Lab/minecraft-bedrock-education-mcp/releases/latest/download/mcp-bridge.mcpack) をダウンロードして、**ダブルクリック**します。
   Minecraft Education に入ります。**ゲームの画面には何も出ません。**
2. ワールドの設定 →「ビヘイビアーパック」→「利用可能」で **MCP Bridge** を有効にします。

**新しい版に入れ替えるとき**も、同じファイルを開きます。ただし**ワールドは前の版を使い続けます。**
ワールドごとに、ビヘイビアーパックの「使用中」から古い **MCP Bridge** を削除し、「利用可能」から
新しい番号のものを有効にしてください。両方とも使用中にすると、**両方が動いてしまいます。**
実際に動いている版は `world.bridge_status` で分かります。

<details>
<summary>手でコピーして入れる（アドオンを自分で直すとき）</summary>

`addon/` を `mcp-bridge` という名前でゲームのパックフォルダへコピーします。

```
%LOCALAPPDATA%\Packages\Microsoft.MinecraftEducationEdition_8wekyb3d8bbwe\LocalState\games\com.mojang\development_behavior_packs\
```

このフォルダは**ゲームの起動時にしか読まれません**。コピーしたら Minecraft Education を完全に
終了して開き直してください。ワールドの再読み込みでは足りず、ゲームはそのことを何も言いません。

</details>

アドオンはワールドの読み取りと**撮影**に要ります。建築は接続だけで足ります。

### 2. サーバをビルドして、MCP クライアントから指す

```bash
npm install
npm run build
```

これで `dist/index.js` ができます。クライアントが起動するのはこれです：

```json
{
  "mcpServers": {
    "minecraft": {
      "command": "node",
      "args": ["path/to/dist/index.js"]
    }
  }
}
```

| フラグ | 環境変数 | 既定 | |
|---|---|---|---|
| `--port N` | `MINECRAFT_MCP_PORT` | 19131 | `/connect` の宛先 |
| `--host H` | `MINECRAFT_MCP_HOST` | この PC のみ | 別の PC のゲームから接続させるときは `0.0.0.0` |
| `--no-encryption` | `MINECRAFT_MCP_NO_ENCRYPTION` | off | **下記** |

**暗号化はゲーム側の設定と合わせる必要があり、食い違っても何も言われません。**
ゲームが暗号化を拒否する設定なら、`/connect` は通ったように見えて**何も返ってきません**。
これは「誰も `/connect` していない」のと見分けが付きません。
繋いだのに静かなときは、他を調べる前にこの設定を疑ってください。

### 3. ゲーム内から接続する

```
/connect localhost:19131
```

**これをするまで何も繋がりません。サーバ側からは繋げません。**

**同じポートのサーバが複数起動しても1つにまとまります。** Claude Desktop（Windows）は同じ
設定のMCPを2つ起動することがあり、Cherry Studio や Claude Code を同じポートで並べることも
あります。最初に起動したものがポートを持ち、残りはそこへ中継するので、`/connect` は常に同じ
ポートへ1回だけで済みます。ポートを持っていたものが終了すると残りが引き継ぎますが、ゲーム側の
接続は切れるので `/connect` を打ち直してください。別のポートを指定したものは独立して動きます。

**Windows では、ループバック除外を入れるまで無言で失敗します。** 教育版はパッケージアプリ（UWP）
なので、除外を入れないと `localhost` に到達できません。**`/connect` は何も言わず、サーバ側にも
接続が現れない** — 上の暗号化の食い違いと見分けが付きません。**管理者権限**のプロンプトから、
1台につき1回。実行後にゲームを再起動してください：

```
CheckNetIsolation.exe LoopbackExempt -a -n=Microsoft.MinecraftEducationEdition_8wekyb3d8bbwe
```

現在の除外一覧は `CheckNetIsolation LoopbackExempt -s` で見られます。

導入はここまでです。**ツールの使い方は、サーバの案内文と各ツールの説明文が持っていて、AIはそこから読みます。**

## Claude Code プラグインとして入れる

このリポジトリは Claude Code のプラグインでもあります。中身は同じサーバと、ツールを使う順番を教える
3つのスキルです。**build**（場所を決める→空き地か読む→`dryRun` で形を作って絵で確かめる→1回で置く→
読み返す）、**film**（構図を探す→1テイクで撮る→終わってから `camera.status`→視点を戻す）、
**redstone**（実機で確かめた部品の向きで回路を置く→入力を切り替えて読み返し、動いたかを確かめる）。
上の手順 2 の代わりになります。手順 1 と 3、ループバックの除外は今までどおり必要です。

```
/plugin marketplace add Mming-Lab/minecraft-bedrock-education-mcp
/plugin install minecraft-bedrock-education@mming-lab
```

入れたあと最初のセッションでサーバをビルドします（`npm ci` と `npm run build`、1分ほど）。
その間に `/mcp` で `minecraft` が失敗と出たら、ビルドが終わってからそこで再接続してください。
プラグインはポート 19131、**暗号化オフ**で起動します。ゲーム側が暗号化を必要とするなら、手順 2 の手動設定を使ってください。

スキルは `/minecraft-bedrock-education:build`・`:film`・`:redstone` で呼べます。
建てて・撮って・回路を作って、と頼むだけでも自動で使われます。

## 取り消しと確認

**`build.undo` は、直前の建築を取り消します。** 呼ぶたびに1つ前へ、20回まで戻れます。建てる前にそこに
あった物も、向きやチェストの中身ごと戻ります。アドオン不要です。知っておくことが3つあります。

- 建築が触れた範囲ごと戻るので、**建てた後に同じ範囲へ置かれた物も消えます。**
- 覚えているのは、ワールドを開いている間だけです。`world.run_command` で打ったコマンドは戻せません。
- 建てた次元にいないと戻せません。

**`plan.verify` は、建てた物を設計と照らし合わせます。** 足りない所と違う所を場所つきで返します。
比べるのはブロックの名前だけで、向きは比べません。見ていない所が残るときは `matches` が `null` になります。

読み取りは、`dimension` を省くとプレイヤーのいる次元を見ます。

## 撮影

`camera.shoot` はカットの列を受け取り、1 本の take として時間どおりに再生します。返ってくるのは
**ゲームが受理した時点**であって、撮り終わった時点ではありません。take はそのままゲームの中で
最後まで走り、結果は後から `camera.status` で聞きます。

最初の take の前に 2 つ:

- **プレイヤーをスペクテイターにしてください。** 自由カメラはチャンクを読まないので、写る先を
  読み込ませるためにプレイヤーを各カットの終点へ tp します。サバイバルのままだと空中に出ます。
- **`world.run_command` でカメラコマンドを手書きしないでください。** あれはゲームが受け取った
  時点で返り、動きは裏で続くので、次のコマンドが前のカットを途中で打ち切ります。7 秒と書いた
  カットは、次の呼び出しまでの間隔ぶんしか続きません。`camera.shoot` はそのために在ります。

take の最中、画面には何も出しません（チャットも進捗も）。3 カット目の 1 行で録画が死ぬからです。
ゲームが拒否したコマンドは保持され、`camera.status` が名指しで返します。

`camera.set` はカメラを 1 つずつ置くもので、構図を目で決めるためのものです。`camera.reset` は
プレイヤーに視界を返します。どちらもアドオン不要です。

## うまくいかないとき

**まず `world.bridge_status`。** これだけは失敗しません（他が失敗したから呼ばれる道具なので）：

| 返答 | 意味 |
|---|---|
| `connected: false` | 誰も `/connect` していない、または暗号化設定の食い違い |
| `upToDate: false` | **ワールドが古いアドオンを使っています。** ワールドの設定のビヘイビアーパックで、古い **MCP Bridge** を外し、新しい番号のものを有効にしてください。手でコピーして入れた場合は、ゲームを完全に終了して開き直してください |
| どちらも正常 | 問題は要求の側です。失敗したツールが理由を言っています |

**`negative` が少し返っても、たいてい正常です。** Bedrock のステータスコードは判定ではありません。
`0個のブロックで満たしました` は負の値ですが「実行されて対象が0個だった」という意味です。
**本当に置けたかは、読んで確かめてください。** 特に**全部**が負のとき（`negativeCount` が
`commandCount` と同じで、`advice` にも出ます）は、チャンクが読み込まれておらず何も置けていない
可能性が高いです。

**`overwritten` もエラーではありません。** 呼び出しは成功していて、後の形状が覆っただけです。

## 高さを広げたワールド

ふつうのワールドは y=-64〜319 です。ビヘイビアパックを使うと、オーバーワールドの高さを -512〜512 の
範囲で変えられます。ツールはそれに合わせて動きます。アドオンがゲームに実際の範囲を聞き、
`world.bridge_status` が `heights` として返し、範囲の外に出る建築は実際の上限と下限を示して断ります。
アドオンが無いと範囲を確かめられないので、そのまま送り、確かめていないことを結果に書きます。
高さを変えるパックは同梱していません。変わるのが高さだけではないためです。パックには
`minecraft:generation` の `void` も書く必要があり、書かないと高さの指定は何も言われずに無視されます。
書くと、まだ行ったことのない土地は何も無い空間として生成されます。新しい範囲の外側になったブロックは
見えなくなります。ワールドのコピーで試してください。

## 開発

`npm run verify` で、Minecraft なしに全部通ります。詳細は [CONTRIBUTING.md](CONTRIBUTING.md)。

## ライセンス

[PolyForm Noncommercial 1.0.0](LICENSE) です。**非商用なら無料で使えます。** 学校などの教育機関での利用、
個人の学習や趣味での利用も含みます。商用利用は対象外なので、希望する場合は Issue でご相談ください。
この説明は要約で、正式な条件は [LICENSE](LICENSE) の本文です。

MIT ライセンスで公開済みの版は、これからも MIT ライセンスで利用できます。
