const timeZone = "Asia/Tokyo";

function japanParts(date: Date): Record<string, number> {
    const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
    }).formatToParts(date);
    return Object.fromEntries(
        parts
            .filter((part) => part.type !== "literal")
            .map((part) => [part.type, Number(part.value)]),
    );
}

export function japanDateKey(date = new Date()): string {
    const parts = japanParts(date);
    return `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(
        parts.day,
    ).padStart(2, "0")}`;
}

export function previousDateKey(dateKey: string): string {
    const [year, month, day] = dateKey.split("-").map(Number);
    const previous = new Date(Date.UTC(year, month - 1, day - 1));
    return `${previous.getUTCFullYear()}-${String(
        previous.getUTCMonth() + 1,
    ).padStart(2, "0")}-${String(previous.getUTCDate()).padStart(2, "0")}`;
}

export function millisecondsUntilJapanMidnight(now = new Date()): number {
    const parts = japanParts(now);
    const currentWallClock = Date.UTC(
        parts.year,
        parts.month - 1,
        parts.day,
        parts.hour,
        parts.minute,
        parts.second,
    );
    const nextMidnight = Date.UTC(parts.year, parts.month - 1, parts.day + 1);
    return Math.max(1000, nextMidnight - currentWallClock);
}
