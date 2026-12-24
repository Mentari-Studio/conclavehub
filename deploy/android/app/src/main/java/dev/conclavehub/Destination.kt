package dev.conclavehub

/** The app's pages, in the web's order. [short] is the label under the icon in the rail. */
enum class Destination(val label: String, val short: String, val icon: String) {
    Activity("Activity", "Activity", "M22 12h-4l-3 9L9 3l-3 9H2"),
    Assistant("Assistant", "Assist", "M12 2a4 4 0 0 1 4 4v1a4 4 0 0 1-8 0V6a4 4 0 0 1 4-4zM5 20a7 7 0 0 1 14 0"),
    Tasks("Task board", "Tasks", "M3 3h7v18H3zM14 3h7v10h-7z"),
    Agents("Agents", "Agents", "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"),
    Sessions("Sessions", "Sess", "M3 4h18v16H3zM7 9l3 3-3 3M12 15h5"),
    Skills("Skills", "Skills", "M12 2l3 7h7l-5.5 4.5 2 7.5-6.5-4.5-6.5 4.5 2-7.5L2 9h7z"),
    Learning("Learning", "Learn", "M5 12a2 2 0 1 0 0-4 2 2 0 0 0 0 4M19 8a2 2 0 1 0 0-4 2 2 0 0 0 0 4M19 20a2 2 0 1 0 0-4 2 2 0 0 0 0 4M7 10l10-4M7 11l10 7"),
    Usage("Usage", "Usage", "M4 20V10M10 20V4M16 20v-7M22 20H2"),
    Traces("Traces", "Traces", "M3 12h4l3-8 4 16 3-8h4"),
    Computers("Computers", "Nodes", "M3 4h18v12H3zM8 20h8M12 16v4"),
    Settings("Settings", "Settings", "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"),
}
