# 参数覆盖 prune_objects 热点优化方案

> 关联文档：[`request-override.md`](request-override.md)（第 5 节 参数覆盖）
> 线上配置与 CPU profile 为本地分析材料（`tmp/onlineOverride.conf.json`、`tmp/pprof_cpu_hot.png`，未入库）

## 1. 背景与问题

### 1.1 现象

线上 CPU profile 显示，Claude 请求的 CPU 几乎全部消耗在参数覆盖上：

```
controller.Relay → relay.ClaudeHelper → ApplyParamOverrideWithRelayInfo
  → ApplyParamOverride → applyOperations → pruneObjects
      ├─ sjson.SetRawBytes   ≈ 75%   (appendRawPaths → gjson.Get / memmove / growslice)
      └─ gjson.GetBytes      ≈ 15%
```

### 1.2 触发的规则

线上配置共 37 条 operation，其中第 30–33 条是 `prune_objects`：

| # | 作用 | path | 外层条件 | 每请求执行次数 |
|---|---|---|---|---|
| 30 | 老模型删除 `role=system` 的消息 | `messages` | model 不匹配新模型正则（含非 Claude 模型） | 1 |
| 31 | 删除空 text 块 | **`messages.*.content`** | `model` 前缀 `claude-` | **N** |
| 32 | 删除空或缺失 thinking 的 thinking 块 | **`messages.*.content`** | `model` 前缀 `claude-` | **N** |
| 33 | 删除 content 为 `[]` 的消息 | `messages` | `model` 前缀 `claude-` | 1 |

热点来自 31 和 32：路径带通配符，而且所有 Claude 请求都会执行。

### 1.3 根因

`applyOperations`（`relay/common/override.go`）对通配路径的处理方式：

1. `resolveOperationPaths → expandWildcardPaths`：把整个 body Unmarshal 一次，展开成 `messages.0.content` … `messages.N-1.content`，共 N 条路径。
2. 对每条路径各调用一次 `pruneObjects`：
   - `gjson.GetBytes(data, path)`：从 body 开头扫描到第 i 条消息，O(S)。
   - 把这条 content Unmarshal 出来，对每个块 `common.Marshal` 后再用 gjson 求条件（`shouldPruneObject`）。
   - 把 content 再 Marshal 回去。
   - **`sjson.SetRawBytes(data, path, cleaned)`：重新解析定位，分配并拷贝一份新的整 body，O(S)。不管有没有删东西，都会无条件写回。**

单条规则的成本是 **O(N·S)**（N 为消息数，S 为 body 大小）。按 N≈500、S≈1MB 估算，规则 31 和 32 合计约 1000 次整 body 的拷贝和解析。而绝大多数请求里根本没有空块，这些工作全部是白做的。

问题的本质是：参数覆盖引擎把 body 当作**不可变字节**，每改一处就要"解析定位 + 整体拷贝"，总成本是 `操作数 × 展开路径数 × S`。

### 1.4 附带问题

无条件写回会把每条消息的 content 重新 Marshal：key 按字母重排，字符串转义也被规范化。发往上游的字节和客户端原始字节不一致。

## 2. prune_objects 语义（实现前必须保持）

配置：`{"mode":"prune_objects","path":P,"value":V,"conditions":[...]}`

- 外层 `conditions`：决定这条操作是否执行，求值对象是整个 body。body 中取不到的字段会回退到请求上下文中取。
- `value` 有以下写法：
  - 字符串，等价于 `type == 值`；
  - 对象，可包含：`where`（每个 key 做 `full` 全等比较）、`conditions`（完整条件语法）、`type`、`logic`（默认 **AND**）、`recursive`（默认 **true**）。
- 遍历逻辑（`pruneObjectsNode`）：
  - **数组**：逐个处理元素，被判定删除的元素丢弃。**不管 `recursive` 是什么，嵌套的数组都会继续往下处理。**
  - **对象**：
    1. 先对它自身求条件（先 Marshal 再用 gjson 求值）；
    2. 命中且不是根节点，就删除；
    3. `recursive=false` 时到此为止；
    4. `recursive=true` 时继续递归各字段，命中的字段整个删掉。
  - **根节点即使命中也不删**，但它的条件**仍会被求值**，求值出错会导致整条操作失败。
- 条件求值（`checkSingleCondition`）有三个要点：
  1. 先在当前对象里取 path，取不到再到上下文 JSON 里取；两边都取不到时，结果由 `pass_missing_key` 决定。
  2. `checkConditions` **不短路**：所有条件都会求值，任何一个报错，整体就报错。
  3. `full` 模式下类型不同会**报错**，而不是返回 false。
- 出错时（fail-open）：整条操作回滚（`applyOperations` 在每条操作前对整个 body 做快照），记一条 `SysError` 后跳过。

## 3. 讨论过的方案

| 方案 | 内容 | 结论 |
|---|---|---|
| 0. 只改配置门控 | 外层加一个 gjson 探测条件，没有空块时整条跳过 | 规则 31 可以做到（`messages.#.content\|@flatten\|#(type=="text")#\|#(text=="")#\|#`）；**规则 32 无法覆盖"thinking 字段缺失"的情况**（实测 `#(!thinking)` 和 `#(thinking!%"?*")` 都不行）。不采用 |
| A. 没删东西就不写回 | `pruneObjectsNode` 额外返回 changed 标记 | 约 10 行，能去掉约 75%，但剩下 N 次 `GetBytes` 仍是 O(N·S)。作为兜底思路 |
| B. gjson 单次遍历 + 字节拼接 | `ForEach` 拿到元素的字节偏移，删除时按区间拼接 | O(S)，不加依赖，但要自己处理逗号和空白。和 C 二选一 |
| C. sonic/ast 惰性树（**采用**） | 解析一次，在树上原地删除，输出一次 | O(S)，删除逻辑简单，也为以后整体改造 `applyOperations` 打基础 |
| 自研惰性树 | 节点同时保存 raw 和 obj，加版本号、parent 指针、ForRead/ForEdit | 方向正确，但有几个问题：raw 和 obj 两份数据需要同步，容易出错；`map[string]any` 会丢 key 顺序和子节点的惰性；解析器正确性的成本高。sonic/ast 已经实现了这些，不自研 |
| 职责分离 | 把固定的 Bedrock 兼容规则写进 adaptor 代码，在 Marshal 前直接改 DTO | 更本质的长期方向，本次不做（见第 8 节） |

### 3.1 sonic/ast 实测（Go 1.26，darwin/arm64，独立临时模块）

| 性质 | 结果 |
|---|---|
| 惰性解析 | 未访问的子树保持原始字节，包括 `中` 转义和空白 |
| 修改后输出 | 只有被展开过的容器重新输出结构，并压缩空白；未碰到的子节点原样拷贝 |
| key 顺序 | 保持原顺序 |
| `Set` / `Unset` / `UnsetByIndex` | 都正常，不需要整体拷贝 |
| 坑 1 | 未加载的数组直接调 `Len()` 返回 **0**，必须先 `LoadAll()` 或者用 `ForEach` |
| 坑 2 | 当前间接依赖的 **v1.14.1 在 Go 1.26 下编译失败**（`internal/rt: undefined: GoMapIterator`） |
| 坑 3 | **v1.15.2 在 Go 1.27 下会让进程随机崩溃**。它只给 go<1.27 提供原生实现，go1.27 会退回纯 Go 的兼容实现（`api_compat.go`）。兼容实现里 `skipString` 在栈上留下一个指向字符串末尾之后的指针，body 恰好贴着 span 边界分配时，GC 会报 `fatal error: found bad pointer in Go heap`，这个错误无法 recover，进程直接退出。**v1.15.5** 已经把原生实现扩展到 go<1.28，也修复了兼容实现里的这个指针问题；在 go1.27.4 上用基准测试反复运行 40 次，没有出现崩溃 |
| 并发 | 不安全。每个请求单独一棵树，不存在并发问题 |

### 3.2 讨论中修正过的设计点

1. **不能"先分组再分别执行"**：操作之间有先后依赖，例如规则 33 依赖 31、32 先执行；每条操作的条件也是基于前面操作执行完之后的 body 求值的。必须**按原顺序逐条分派**：在白名单内的走 sonic，其余走旧实现。
2. **执行失败不退回旧实现重试**：
   - "不支持"在执行前由白名单判定，属于路由问题；
   - "执行失败"和旧实现一样 fail-open，跳过这条操作。

   如果退回重试，同一条操作会有两套语义，而且失败原因（类型不匹配、regex 错误等）在旧实现上一般也会再次出现。
3. **读路径（条件求值）不必拆前缀**：复杂 gjson 路径的前缀几乎就是整个 body。做法是：纯点号路径直接在树上求值，其余在带缓存的整 body 字节上用 gjson 求值。
4. **fail-open 不需要退化成"允许局部错误"**：每条操作分成 plan 和 commit 两个阶段。条件求值、路径解析、取值计算这些**可能出错**的步骤都放在 plan 阶段，不修改数据；commit 阶段只在已定位好的节点上执行 Set 或 Unset，**不会出错**。这样不需要整 body 快照，也能保证单条操作的原子性。

## 4. 目标架构（演进方向）

```go
doc := newOverrideDoc(jsonData)        // 同一时刻只有一种形态是最新的：bytes 或 sonic 树
for _, op := range operations {        // 保持原顺序
    ok, err := checkConditions(doc.Bytes(), contextJSON, ...)   // 树被改过才 Marshal，否则直接用缓存
    if sonicCapable(op) {              // 白名单：mode 在名单内，并且 path 只含普通段和 *
        err = applyOpOnTree(doc.Tree(), op)    // plan → commit；bytes 转树用 NewRaw，O(1)
    } else {
        err = applyOpOnBytes(doc, op)          // 旧实现；完成后树标记为过期
    }
}
return doc.Bytes()
```

以后每迁移一个 mode，只需两步：把它加进白名单，再实现对应的 `applyOpOnTree` 分支。测试统一采用"强制全部走旧实现"和"按白名单分派"两种方式的输出对比。

**为什么第一批不引入 `overrideDoc`：** 条件目前都是用 gjson 在字节上求值，所以每条修改了数据的树操作之后，下一条操作求条件前都必须 Marshal 一次。这和每条 prune 操作"自己 NewRaw、自己 Marshal"的成本完全一样。只有把条件求值也搬到树上之后（见第 8 节），`overrideDoc` 才能带来"一次加载、多次修改、一次写回"的收益。在那之前引入它只会增加代码，没有实际收益。

## 5. 第一批改动点（最终版）

范围：**只改 `prune_objects` 分支**，白名单要求 `recursive=false`，并且 path 只含普通段和 `*`。其余情况的行为完全不变。

### 5.1 依赖

- `go.mod`：把 `github.com/bytedance/sonic` 从 indirect v1.14.1 改为 direct **v1.15.5**（`go get github.com/bytedance/sonic@v1.15.5`）。`go get` 可能会顺手改动其他无关的 require 行，提交前要核对 diff。
- 确认 `gin v1.9.1` 在 sonic 升级后能正常编译。gin 只在 `sonic` build tag 下使用 sonic，但还是要实际 build 一遍确认。

### 5.2 `applyOperations`（`relay/common/override.go`）

1. **跳过 prune 的通配预展开**：路径解析这一步对 `prune_objects` 不再预先执行，改为在 prune 分支内部按需处理。这样省掉 `expandWildcardPaths` 里的整 body Unmarshal。

   ```go
   if isPathBasedOperation(op.Mode) && op.Mode != "prune_objects" {
       opPaths, err = resolveOperationPaths(result, opPath)
       ...
   }
   ```

2. **改写 prune 分支**：

   ```go
   case "prune_objects":
       var opts pruneObjectsOptions
       opts, err = parsePruneObjectsOptions(op.Value)
       if err != nil {
           break
       }
       if !opts.recursive && isTreePrunablePath(opPath) {
           result, err = pruneObjectsOnTree(result, opPath, contextJSON, opts)
           break
       }
       // 兜底：旧实现，行为不变
       opPaths, err = resolveOperationPaths(result, opPath)
       for _, path := range opPaths {
           if result, err = pruneObjectsWithOptions(result, path, contextJSON, opts); err != nil {
               break
           }
       }
   ```

   同时把 `pruneObjects` 的签名改为接收已经解析好的 `opts`（函数名不变），避免重复解析。它目前只有这一个调用方，直接改即可。实现时 `prune_objects` 直接从 `isPathBasedOperation` 的列表中移除，效果与上面的条件判断相同。

3. 外层快照和回滚逻辑**保持不变**。新函数的错误都发生在修改之前，快照回滚对它来说是多余的，但无害，并且和其他 mode 保持一致。

### 5.3 新增 `isTreePrunablePath(path string) bool`

白名单判断：

- `""`（根）：允许。
- 按 `.` 切分后，每一段要么是 `*`，要么是**普通段**：非空，且不包含 `\ * ? # @ | ( ) [ ] { } ! " = < > %` 中的任何字符。
- 负数下标已经在前面由 `processNegativeIndex` 转换成正数，这里只会看到数字段。

### 5.4 新增 `pruneObjectsOnTree(data []byte, path, contextJSON string, opts pruneObjectsOptions) ([]byte, error)`

```
root := ast.NewRaw(string(data))
if err := root.Check(); err != nil { return nil, err }

// 1. 定位目标（在树上展开通配）
targets := walk(root, segments)
    段为 "*"：对象 → ForEach 每个值；数组 → ForEach 每个元素；其他 → 无匹配
    数字段：数组 → Index(i)；对象 → Get(seg)        // 和 gjson/sjson 的语义一致
    普通段：对象 → Get(seg)；其他 → 无匹配
    节点不存在 → 无匹配（旧实现：路径不存在时原样返回）

// 2. plan：只判断，不修改
for 每个 target:
    数组 → planArray(target)：
        ForEach 每个元素 elem（下标为 i）:
            elem 是对象 → raw := elem.Raw(); hit, err := checkConditions([]byte(raw), contextJSON, opts.conditions, opts.logic)
                          err → return err；hit → 记录 (target, i)
            elem 是数组 → 递归 planArray(elem)        // 对齐旧语义：数组内嵌套的数组不受 recursive 限制
            其他 → 跳过
    对象 → 对它自身求一次条件，err → return err；结果丢弃       // 对齐旧语义：根对象不删，但会求值
    标量 → 跳过

// 3. 一个都没命中 → return data, nil（零分配，原字节返回）

// 4. commit：同一个数组内按下标从大到小 UnsetByIndex
return root.MarshalJSON()
```

注意：

- 遍历数组前要先 `LoadAll()`，或者用 `ForEach`，不能直接用 `Len()`（见 3.1 坑 1）。
- `elem.Raw()` 返回 string，转成 `[]byte` 会产生一次与元素大小相同的分配，总量是 O(S)，可以接受。
- 实现完成后，需要单独验证 `UnsetByIndex` 的下标语义（删除后后续元素是否前移）。按降序删除对两种语义都成立。

### 5.5 和旧实现的行为差异（需要知晓）

| 项 | 旧 | 新 | 影响 |
|---|---|---|---|
| 没命中时 | 每条 content 都被重新 Marshal（key 重排、转义规范化） | 原始字节原样返回 | **上线瞬间，进行中会话的上游 prompt cache 前缀可能失效一轮，之后恢复稳定。建议低峰发布** |
| 命中时的输出 | 被处理的 content 整体重新 Marshal | 只有被展开过的容器压缩空白，其余字节不变 | 更接近客户端原文 |
| 条件求值的输入 | 节点先 Marshal（数字经过 float64，超大整数会丢精度） | 元素的原始字节 | 更准确；实际场景中比较结果一致 |
| 错误语义 | 任一条件出错，整条操作回滚 | 相同 | 无 |
| `recursive=true`，或路径含其他 gjson 语法 | — | 走旧实现 | 无 |

## 6. 测试与验证

### 6.1 回归测试

在 `relay/common/override_test.go` 中加一组表驱动用例，使用 `require` / `assert`：

- **不命中时字节不变**：输出与输入完全相同，包括空白、转义和 key 顺序。
- **新旧等价**：同一组 body，分别用旧实现（逐条路径调用 `pruneObjectsWithOptions`）和新实现执行，结果按 JSON 语义比较是否相等。覆盖：
  - 线上 4 条 prune 规则；
  - content 为字符串、content 为 `[]`；
  - `tool_use.input` 内嵌 `{"type":"text","text":""}`，在 recursive=false 时不能被删；
  - 数组内嵌套数组；
  - 目标是对象、目标是标量、路径不存在、根路径 `""`、负数下标；
  - 条件类型不匹配时报错，body 保持不变（fail-open）。
- **`recursive=true` 时仍走旧实现**。

### 6.2 验证命令

本地 go 1.26.2 低于 go.mod 要求的 1.26.10，需要设置 `GOTOOLCHAIN=auto`：

```bash
GOTOOLCHAIN=auto go build ./...
GOTOOLCHAIN=auto go test ./relay/common/...
GOTOOLCHAIN=auto go test ./relay/... ./controller/... ./service/...
```

### 6.3 性能对比（基准测试，不入库）

仓库规则不鼓励提交基于耗时比较的性能测试，所以基准测试只作为临时文件使用：复制进 `relay/common/` 运行，跑完后删除。

**1. 基准测试文件**：保存为 `/tmp/zz_override_bench_test.go`。

它会读取环境变量 `OVERRIDE_CONF` 指向的参数覆盖配置，生成 100 条和 500 条消息的合成 Claude body。user 消息是 tool_result，assistant 消息是 thinking + text + tool_use，都不含空块，代表最常见的"不命中"场景。

```go
package common

import (
	"fmt"
	"os"
	"strings"
	"testing"

	common2 "github.com/QuantumNous/new-api/common"
)

func buildOverrideBenchBody(n int) []byte {
	var b strings.Builder
	b.WriteString(`{"model":"claude-sonnet-4-5","max_tokens":4096,"system":[{"type":"text","text":"You are helpful."}],"messages":[`)
	pad := strings.Repeat("lorem ipsum dolor sit amet ", 70)
	for i := range n {
		if i > 0 {
			b.WriteString(",")
		}
		if i%2 == 0 {
			fmt.Fprintf(&b, `{"role":"user","content":[{"type":"tool_result","tool_use_id":"t%d","content":"%s"}]}`, i, pad)
		} else {
			fmt.Fprintf(&b, `{"role":"assistant","content":[{"type":"thinking","thinking":"%s","signature":"sig%d"},{"type":"text","text":"%s"},{"type":"tool_use","id":"t%d","name":"bash","input":{"command":"ls"}}]}`, pad[:200], i, pad[:300], i)
		}
	}
	b.WriteString(`]}`)
	return []byte(b.String())
}

func BenchmarkOnlineOverride(b *testing.B) {
	confPath := os.Getenv("OVERRIDE_CONF")
	if confPath == "" {
		b.Skip("OVERRIDE_CONF not set")
	}
	raw, err := os.ReadFile(confPath)
	if err != nil {
		b.Fatal(err)
	}
	var override map[string]any
	if err := common2.Unmarshal(raw, &override); err != nil {
		b.Fatal(err)
	}
	ctx := map[string]any{"model": "claude-sonnet-4-5"}
	for _, n := range []int{100, 500} {
		body := buildOverrideBenchBody(n)
		b.Run(fmt.Sprintf("msgs=%d_size=%dKB", n, len(body)/1024), func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				if _, err := ApplyParamOverride(body, override, ctx); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}
```

**2. 运行对比**：在仓库根目录执行。改动前的基线 `BASE` 取本次提交的父提交。

```bash
export GOTOOLCHAIN=auto
export OVERRIDE_CONF=$PWD/tmp/onlineOverride.conf.json   # 线上参数覆盖配置
BASE=HEAD~1                                              # 改动前的基线提交

# 改动前
git worktree add -q /tmp/na-base "$BASE"
cp /tmp/zz_override_bench_test.go /tmp/na-base/relay/common/
(cd /tmp/na-base && go test ./relay/common/ -run '^$' -bench BenchmarkOnlineOverride -benchtime 3s -count 5 | tee /tmp/bench-before.txt)
git worktree remove --force /tmp/na-base

# 改动后
cp /tmp/zz_override_bench_test.go relay/common/
go test ./relay/common/ -run '^$' -bench BenchmarkOnlineOverride -benchtime 3s -count 5 | tee /tmp/bench-after.txt
rm relay/common/zz_override_bench_test.go

# 可选：统计显著性对比（go install golang.org/x/perf/cmd/benchstat@latest）
benchstat /tmp/bench-before.txt /tmp/bench-after.txt
```

如果条件允许，再到灰度环境抓一次 CPU profile 做对比。

### 6.4 实测结果（已实现）

线上完整配置（37 条 operation），合成的 Claude body（user 消息为 tool_result，assistant 消息为 thinking + text + tool_use），darwin/arm64，`ApplyParamOverride` 单次耗时：

| body | 改动前（HEAD） | 改动后 | 提速 |
|---|---|---|---|
| 100 条消息 / 129KB | 28.5ms，55MB，41k allocs | 4.6ms，5.6MB，5.1k allocs | 6.2× |
| 500 条消息 / 649KB | **469ms，1.15GB**，205k allocs | **23.4ms，30MB**，23k allocs | **20×** |

消息数从 100 增加到 500 时，改动前耗时增长约 16 倍（平方级），改动后增长约 5 倍（线性）。测试环境为 go1.27.4、sonic v1.15.5。

## 7. 风险与注意点

- **sonic 和 Go 版本的绑定（重要）**：sonic 的原生实现只覆盖指定范围的 Go 版本（v1.15.5 覆盖 go<1.28），超出范围会**静默**退回纯 Go 的兼容实现，而兼容实现出过 unsafe 指针 bug（见 3.1 坑 3）。所以**每次升级 Go（包括 `GOTOOLCHAIN=auto` 自动选用的新版本）都要同时确认 sonic 版本**。检查命令是 `go list -f '{{.GoFiles}}' github.com/bytedance/sonic/ast`，输出里应该包含 `api.go`；如果变成 `api_compat.go`，说明已经退回兼容实现。
- **sonic 的 `Len()` 坑**：未加载的数组返回 0。
- **prompt cache 前缀变化**：上线瞬间会有一次切换（见 5.5）。
- **条件回退到上下文**：prune 的元素条件如果 path 恰好和上下文的 key 重名（如 `model`、`user_group`），元素里缺少这个字段时会取到请求级的值。这是旧实现已有的行为，新实现保持一致，**不修复**，在文档里注明。
- **audit**：`prune_objects` 目前不写 audit，保持不变。

## 8. 后续演进

1. **第二批**：
   - 引入 `overrideDoc`（bytes 和树两种形态，带缓存）；
   - 纯点号路径的条件直接在树上求值；
   - 把 `delete`、`set`、`regex_replace` 迁移到树上，按 plan/commit 实现；
   - 迁移完的 mode 不再需要整 body 快照。
2. **预编译**：渠道配置加载时，把 operations、条件、prune options、条件值的 gjson 表示预先解析好。现在 `checkSingleCondition` 每次求值都要 `common.Marshal(condition.Value)`，prune 场景下会随块的数量线性放大。
3. **职责分离**：线上 37 条操作大部分是固定的 Bedrock 协议约束（strict、defer_loading、空块、endpoint_signature、thinking 转 adaptive 等）。这些应该沉淀进 adaptor 代码，在 Marshal 之前直接修改 `dto.ClaudeRequest`：零额外解析、类型安全、可以写单测。配置引擎只保留给真正动态的规则和线上紧急止血。
