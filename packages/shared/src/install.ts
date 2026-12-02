/**
 * The install script people run, shown in the dashboard for adding servers. It points at the
 * repository's default branch, like REPO in deploy/install.sh.
 */
export const INSTALL_SCRIPT_URL = "https://raw.githubusercontent.com/AkivaMajowka/instatickit/main/deploy/install.sh";

/** Where the install script puts InstaticKit, unless told otherwise with --dir. */
export const DEFAULT_INSTALL_DIR = "/opt/instatickit";
