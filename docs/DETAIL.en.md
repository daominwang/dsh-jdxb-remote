1. Enter an access key below, or choose **Generate randomly**, then select **Save**. The new key takes effect as soon as it is saved; keep it somewhere safe.
2. Keep the node-baby (Xiaobao) virtual mesh or port mapping healthy and pointed at this DSH on the local machine.
3. Open the remote address on your phone or another computer, and enter the access key on the sign-in page.

On a fresh install with no key configured, the plugin generates and saves one automatically. To view or change the key, open this plugin's details in DSH on the local desktop; remote pages only use the key to sign in.

In **Remote access entry**, view and copy the full sign-in address (actual entry plus `/__jdxb/login`), or enter a port 1–65535 and select **Save port**. Saving rebuilds the entry on the new port; point the node-baby mapping or mesh at it. If that port was occupied and is freed, save the same port again; the page sends one local retry request, with no automatic retries.

If `JDXB_INGRESS_PORT` or `JDXB_PUBLIC_URL` is set at startup, this section is read-only, page edits will not take effect, and the environment value wins. Remote pages only sign in; manage the entry on the local desktop.
