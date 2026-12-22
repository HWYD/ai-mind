import { ArrowRight } from 'lucide-react'
import { useMemo } from 'react'

import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

const QUESTION_OPTIONS = [
    // A. 简单问答与基础工具
    // '357 × 28 + 999 等于多少？请写出计算过程。',
    // '25 摄氏度等于多少华氏度？',
    // '今天是星期几？距离下一个周末还有几天？',
    // '把这段 JSON 格式化，并检查字段结构是否合理：{"name":"AI Mind","version":"0.6.4"}',

    '用一个实际例子解释 Tool Calling 和 MCP 有什么区别。',

    // B. 联网搜索与网页读取
    '搜索最近一周 AI Agent 领域值得关注的3项进展，附上来源。',
    '比较 LangChain 和 LangGraph 的定位、优缺点和适用场景。',
    '读取 Vue 官方文档 https://cn.vuejs.org/guide/introduction，总结核心概念。',
    '打开 https://www.deepseek.com/，总结官网展示的产品和主要能力。',
    '搜索3篇近期关于 RAG 评测的文章，归纳共同结论和不同观点。',

    // C. MCP 与地理位置
    '帮我找广州体育西路附近值得去的茶餐厅，比较招牌菜、人均消费和推荐理由。',
    '从广州塔到广州南站开车大约多少公里、需要多久？',
    '116.397128,39.916527 是什么地方？附近1公里有哪些地铁站？',
    '杭州西湖一日游怎么安排？按游玩顺序给出路线和交通建议。',
    '帮我找广州珠江新城附近的3家咖啡馆，比较评分、营业时间和人均消费。',
    '帮我规划广州到深圳的一日游，比较高铁和自驾两种出行方式的时间、费用及行程安排。',

    // D. 动态生图
    '画一只趴在窗边晒太阳的橘猫，温暖、简洁的插画风格。',
    '帮我生成一张猫咪在海边散步的图片',
    '帮我生成一只小狗在草地上玩耍的图片',

    // E. 综合任务与内容处理
    '帮我规划北京三日游，查询主要景点开放时间，并按地理位置安排每天路线。',
    '帮我找一个适合周末去的广州博物馆，查开放时间、地址和附近交通。',
    '比较目前主流的3款 AI 编程助手，从功能、价格、使用限制和适用场景分析各自的优缺点。',
    '帮我策划一次广州周末朋友聚会，推荐活动地点，安排半天行程并估算人均预算。',
    '调研三款主流在线协作工具，比较核心功能、价格和适用场景，并给出选择建议。',
    '为一家新开的咖啡店制定一周社交媒体内容计划，安排每天的主题、发布形式和文案方向。',

    // F. 资料空间与文件交付
    '规划广州两日游的行程、交通和预算，然后整理成一份 Markdown 文件，可以直接下载的。',
    '帮我生成一张上海外滩夜景插画，用作 PPT 封面，可以下载的。',
    '帮我做一份工作周报模板，整理成 Markdown 文件，分完成情况、遇到的问题和下周计划三部分。',
    '画一张奶茶店夏季新品菜单海报，再把海报文案整理成 word 文件一起给我。',
]

function createSeed(seedText: string) {
    let seed = 0

    for (const character of seedText) {
        seed = (seed * 31 + character.charCodeAt(0)) >>> 0
    }

    return seed || 1
}

function nextSeed(seed: number) {
    return (seed * 1664525 + 1013904223) >>> 0
}

function pickStableQuestions(seedText: string) {
    return shuffleQuestions(QUESTION_OPTIONS, createSeed(seedText)).slice(0, 3)
}

function shuffleQuestions(sourceQuestions: string[], initialSeed: number) {
    const questions = [...sourceQuestions]
    let seed = initialSeed

    for (let index = questions.length - 1; index > 0; index -= 1) {
        seed = nextSeed(seed)
        const swapIndex = seed % (index + 1)
        const current = questions[index]

        questions[index] = questions[swapIndex]
        questions[swapIndex] = current
    }

    return questions
}

export function FollowUpSuggestions({
    seed,
    questions: explicitQuestions,
    className,
    disabled = false,
    onSelectQuestion,
}: {
    seed: string
    questions?: readonly string[]
    className?: string
    disabled?: boolean
    onSelectQuestion: (question: string) => void
}) {
    const questions = useMemo(() => explicitQuestions ?? pickStableQuestions(seed), [explicitQuestions, seed])

    return (
        <div className={cn('mt-4 flex flex-col items-start gap-2.5', className)}>
            {questions.map(question => (
                <Button
                    key={question}
                    type="button"
                    variant="ghost"
                    disabled={disabled}
                    onClick={() => onSelectQuestion(question)}
                    className="group/button h-auto max-w-full cursor-pointer justify-start rounded-2xl border border-transparent bg-muted/65 px-4 py-2.5 text-left text-sm font-medium text-foreground shadow-none transition-[background-color,border-color,box-shadow,transform] hover:translate-x-1 hover:border-[var(--composer-focus-border)] hover:bg-[var(--composer-focus-soft)] hover:shadow-sm active:translate-x-0.5"
                >
                    <span className="flex min-w-0 items-center gap-2">
                        <span className="truncate">{question}</span>
                        <ArrowRight
                            className="size-3.5 shrink-0 text-muted-foreground transition-transform group-hover/button:translate-x-0.5"
                            strokeWidth={2.2}
                        />
                    </span>
                </Button>
            ))}
        </div>
    )
}
