export const artifactRemovedEvent = 'ai-mind:artifact-removed'

export function artifactContentPath(id: string) {
    return `/api/chat/artifacts/${encodeURIComponent(id)}/content`
}

export function isArtifactUnavailable(status: number) {
    return status === 403 || status === 404 || status === 410
}

export async function downloadArtifact({ id, fileName, expiresAt }: { id: string; fileName: string; expiresAt: string }) {
    try {
        if (Date.now() >= Date.parse(expiresAt)) return 'unavailable'

        const response = await fetch(`${artifactContentPath(id)}?download=1`, { cache: 'no-store' })
        if (!response.ok) return isArtifactUnavailable(response.status) ? 'unavailable' : 'failed'

        const blob = await response.blob()
        if (Date.now() >= Date.parse(expiresAt)) return 'unavailable'

        const objectUrl = URL.createObjectURL(blob)
        const link = document.createElement('a')
        link.href = objectUrl
        link.download = fileName
        link.click()
        window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000)
        return 'downloaded'
    } catch {
        return 'failed'
    }
}
