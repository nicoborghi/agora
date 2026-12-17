// What changed in each version, in plain words, for the "What's new" window shown once after
// an update (and from Settings → Advanced). Newest first; each item is [title, one line].

export const CHANGES = [
  {
    version: '0.8.0',
    items: [
      ['Better search', 'Search looks in the open conversation first. Switch to the whole workspace or everything, pick a date, and use the Search button in the bar to get back to your results.'],
      ['Search the server', 'Not found? Search online also checks the server, and finds people and channels you haven\'t talked to yet.'],
      ['Images, links and files', 'A new button next to Details shows what was shared in a conversation. Each link and file can take you back to its message.'],
      ['Members', 'Members are now in Details.'],
      ['Videos', 'Videos play right in the conversation.'],
      ['Remove a link preview', 'Click the × next to a preview. It goes for everyone on your own Slack messages, and just for you on others.'],
      ['Profile pictures', 'Click someone\'s picture to see it bigger.'],
      ['Fixes', 'Missing reactions are back, reply counts are right, a bad connection no longer freezes a conversation, and PNGs sent to Rocket.Chat no longer turn into .txt files.'],
    ],
  },
  {
    version: '0.7.0',
    items: [
      ['Settings, redesigned', 'Settings now looks like the rest of Agora: the sections on the left like your conversations, each section with its own title bar, and long pages that scroll properly.'],
      ['Several Slack workspaces at once', 'After signing in to Slack, a bar lists the workspaces Agora added. Open your other workspaces in the same window, then press Done to add them all.'],
      ['Nothing lost offline', 'A message sent without a connection waits at the end of the conversation, greyed, and is sent as soon as that workspace is back. Cancel puts the text back in the box.'],
      ['Archive size limit', 'Settings, Privacy & storage can cap the message archive: past the limit the oldest messages are removed, never bookmarked or to-do ones. No limit unless you set one.'],
      ['Tidier left bar', 'To-do and Bookmarks share one button with two pages, and the All conversations button can be hidden in Settings, Appearance.'],
      ['Settings for your phone', 'Settings, Advanced shows a QR code with your theme and display choices, for Agora on Android to scan. Sign-ins are never included.'],
    ],
  },
  {
    version: '0.6.0',
    items: [
      ['One line per thread', 'Replies no longer pile up in the conversation. Each thread has one box under its first message: how many replies, how many new, and the new ones to read right there. Once read, the next ones show.'],
      ['Clearer unread', 'New messages look the same everywhere: a "New" line and a bar on the left, red when they mention you. The bars fade as you read.'],
      ['News out of sight', 'A note at the top of the conversation points to new messages further up and to threads with new replies. One click takes you there.'],
      ['GIFs', 'GIFs move in the conversation, including those from Mattermost\'s GIF picker and pasted GIF links. Pasting a GIF from a web page sends the moving picture, not a still.'],
    ],
  },
  {
    version: '0.5.0',
    items: [
      ['Catch-up', 'Home has a Catch-up tab: what is for you, replies in your threads and the busiest conversations since you last looked, today, or the last days. Mark it all read in one click.'],
      ['Focus mode', 'The bell above Settings turns off every popup and sound until you turn it back on. The taskbar shows "zzz" and the tray icon turns gray.'],
      ['Image gallery', 'Details shows every image of a conversation. Open gallery for a larger view by month, with a size slider and a timeline to move through time; arrows step from one image to the next.'],
      ['See what takes space', 'Settings, Privacy & storage shows how much Agora keeps on disk by type: the archive, downloaded files, the image cache, the webview cache. Delete any of them, one file at a time if you like.'],
      ['Download notice', 'A short message says when a file is downloaded, how big it is and how long it is kept.'],
    ],
  },
  {
    version: '0.4.0',
    items: [
      ['To-do list', 'Put any message on your to-do list from its hover bar, or type your own. Give it a priority, a due date with the days left, a project and a note, and tick it off when done. The left bar shows how many are open.'],
      ['Mentions with full names', 'Picking someone whose name has a space now tags them on Slack, and the whole name shows as one mention.'],
      ['Mattermost thread replies notify', 'Replies in threads you follow now reach you, even for threads Agora had not seen before.'],
      ['Rocket.Chat initials', 'People without a picture show the initials of their full name instead of one letter of their username.'],
      ['Code blocks', 'Code sent without a language is coloured only when it looks like code; logs and plain text stay plain.'],
    ],
  },
  {
    version: '0.3.0',
    items: [
      ['PDFs inside Agora', 'PDFs show their first page in the conversation and open in Agora with zoom and a map of the pages. Other files open in your usual app. No more web login.'],
      ['Thread replies you can reach', 'Popups and Home open a reply right inside its thread. Unread dots no longer come back after reconnecting.'],
      ['Replies in the main chat', 'Replies sent to the conversation quote the original once, and folded thread lines show the latest reply.'],
      ['New message menu', 'Copy a link to a message, mark it unread, or copy its text from the … button.'],
      ['Start a conversation', 'The Message button on anyone\'s profile opens a direct conversation, even a new one.'],
      ['Better thread replies', 'Formatting, emoji, attachments, a saved draft, and "Also send to the conversation" on Slack and Rocket.Chat.'],
      ['Workspace emoji', 'Your workspace\'s own emoji show in messages and reactions, with their own tab in the picker.'],
      ['Faster moving around', 'Alt+↑/↓ goes to the conversation above or below; add Shift to jump to the next one with news.'],
      ['Conversation details', 'The ⓘ button shows the description, Slack canvases, bookmarks, pinned messages, images and links.'],
      ['Emoji look', 'Google\'s Noto emoji, the same on every system, in their yellow version.'],
      ['One Agora at a time', 'Starting Agora again brings the open one to the front. "Start at login" now works on every system.'],
      ['Images load once', 'Pictures are kept on disk within the limit in Settings, so they are not downloaded again.'],
      ['Smaller things', 'Zoom in opened images with a map of where you are, shorter link previews, shared Slack messages shown, roomier Settings.'],
    ],
  },
  {
    version: '0.2.0',
    items: [
      ['macOS and Ubuntu', 'Agora now runs on macOS and Ubuntu as well as Windows.'],
      ['Updates by itself', 'New versions install with one click and restart Agora.'],
      ['Who reacted', 'Hover a reaction to see who; right-click it for the list with pictures.'],
      ['Thread notifications', 'Replies in threads you started or joined notify you like mentions.'],
      ['Tidier messages', 'Long code blocks fold after 10 lines; your four favourite emoji are one click away.'],
    ],
  },
];

/** -1, 0 or 1: version a before, equal to, or after b ("0.10.0" after "0.9.1"). */
export function compareVersions(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return Math.sign(d);
  }
  return 0;
}
