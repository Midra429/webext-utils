export type Messages = {
  'page:title': () => string
  'settings:theme': () => 'light' | 'dark'
}

export type Schema = {
  'settings.theme': 'light' | 'dark'
}
