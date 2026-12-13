import { describe, expect, it } from 'vitest'

import { seedreamImageProviderConfig } from '@/lib/ai/image-provider'

describe('seedreamImageProviderConfig', () => {
    it('uses the fixed Agent Plan model, endpoint and reviewed result host', () => {
        expect(seedreamImageProviderConfig).toEqual({
            endpoint: 'https://ark.cn-beijing.volces.com/api/plan/v3/images/generations',
            model: 'doubao-seedream-5.0-flash',
            resultHosts: ['ark-acg-cn-beijing.tos-cn-beijing.volces.com'],
            sizeByAspectRatio: {
                landscape: '2K',
                portrait: '2K',
                square: '2K',
            },
        })
    })
})
