# Flow Converter⁺

Flow Converter⁺ backs up devices, guides recovery for supported drivers, and repairs device references in Homey Flows and Advanced Flows. Open the app’s settings on Homey Pro and choose **Converter**, **Backup**, or **Restore**.

## Connect to Homey

1. In the Homey Web App, open **Settings → API Keys** and choose **New API Key**.
2. Name the key **Flow Converter⁺** and enable **Manage Devices** and **Manage and Run Flows**.
3. Paste the key into the app’s **API key** section and save it.

The API key panel checks for missing and extra permissions when you save a key or open settings. If you need a replacement, create a new key in Homey with just the two permissions above. When you clear the saved key, the three tools are hidden until you save a key again. Backups stay in the library.

## Backup

Choose **Single** or **Multiple**. Search for devices by name or ID, or filter by app and technology. The picker shows each device’s app and technology. In **Multiple**, **Select shown** adds all matching devices to the selection and keeps any earlier selections. Review group dependencies and choose whether to include accessible members.

Choose **Create backup**, review the settings and Flows captured in **Backup summary**, then enter an optional **Backup name** and choose **Save on Homey**. The name appears in the Restore library. Back up devices while they still exist in Homey. Version 1 single-device snapshots contain device information and Flow references only. Create a fresh backup to capture supported settings values.

The library holds up to 50 single-device backups of up to 64 KiB each. A multiple-device backup can hold up to 512 devices and 4 MiB. Saved backups are encrypted with an installation-specific key kept in the app’s settings.

### Transfer codes

Use **Copy transfer code** in **Backup summary** after creating a backup. In **Multiple**, open **Export transfer code** first. Keep a copy outside Homey before moving to another installation or uninstalling the app. Prefer a password-protected code for backups with private settings such as camera URLs. Anyone who has an unprotected code can read its contents. Keep the export password separately.

In the destination app, go to **Restore → Import a backup**, paste the code, enter its password if required, and choose **Validate and load**. Choose **Save imported backup** to keep it in the local library.

## Restore

Select a saved backup in **Restore** and choose **Open backup**, or import a transfer code. The app recognizes the backup format and shows the appropriate controls. A multiple-device backup uses the same workflow when it contains only one device. **Delete backup** removes the saved backup and its restore progress after confirmation.

Restoring applies supported settings and can reconnect saved device references in Flows that still exist. Deleted Flows and Insights history are outside the scope of a device backup. Review the preview and test the affected Flows after recovery.

### Single device

Preview changes against an existing compatible device. For a missing Zigbee device, start by checking for the original hardware. For a v2 backup with a saved camera URL, **Recreate missing virtual IP camera** is available when the Virtual IP Camera driver and the saved zone are present. If the camera is created and a later step fails, refresh the device list and select that camera to finish.

### Multiple devices

Open a batch restore to see which devices are restored, ready for review, missing, or waiting for members. Follow **Pair missing devices**, **Restore devices**, then **Repair Flows** on the same page. Previews and confirmations appear beside each action.

Guided Zigbee pairing offers one missing device at a time, with known mains-powered devices first. Check the order for devices whose backup has no power information. Use **Pair later** if a suggested device is unavailable. The panel shows which device Homey is waiting for and provides **Cancel pairing** beside the status. After a match, preview that device's restore or continue pairing the next one.

When the original Zigbee driver provides pairing instructions, they appear in the active pairing panel in both recovery views. The panel uses Homey's language when available and shows the driver's illustration if Homey can load it.

**Use a device already added in Homey** lets you refresh the list and select a target you paired through the original app. The device must pass the driver and class checks. A Zigbee backup with a hardware fingerprint requires the original hardware. Use **Converter** for intentional device swaps.

During a multi-device restore, **Stop after this device** lets the current device finish and saves its progress. Reload the same saved backup to resume. Preview Flow repair after mapping devices. A Flow with an unresolved device is deferred until the device is available and mapped.

In **Pair missing devices**, choose a missing app or software device and select **Pair device**. Flow Converter⁺ checks the original driver's pairing procedure and shows a preview for supported discovery and sign-in views. **Pair and restore** starts the confirmed attempt. Pairing passwords entered here are used for that attempt.

**Pairing check** shows which screens the original driver exposes, which identity fields the backup captured, and how many candidates match when discovery runs. It explains when setup requires the original app, sign-in, or an identity that can be verified.

Flow Converter⁺ can use a driver's standard sign-in, discovery, and add sequence when it follows opening screens. Complete any extra setup through the original wizard if the driver requires it.

For custom screens, OAuth, MFA, and app-level sign-in, follow the handoff to Homey. When the original app finishes setup, return to Restore and refresh the device list to preview the replacement.

For Z-Wave, complete inclusion and any security prompt in Homey before selecting the replacement. Flow Converter⁺ checks the driver and captured model fields. Homey manages radio topology and security settings.

The built-in Virtual Button and Virtual Socket use the software device offered by Homey’s standard pairing views. Review any existing tile with the same name and zone before retrying.

For a missing Z-Wave device, **Check pairing in the original app** opens a brief session to check the saved model against the driver’s wizard. When inspection finishes, open Add Device in Homey and follow that wizard to include the hardware.

**Z-Wave public test.** Physical inclusion and security prompts have not been tested. Feedback on Z-Wave pairing and restore is welcome.

Fresh Z-Wave backups record the recognized negotiated security class for comparison. A replacement must have the saved class or stronger. Older backups without this evidence still use the driver and model checks.

Native Homey groups with a readable member list can be recreated after all members are ready. Use the original app to restore private configuration, such as an Advanced Virtual Device template or a third-party group’s member rules, then select the device in Restore.

### Guided Zigbee recovery (experimental)

Create and save a fresh snapshot while the original device is still present. Verify **Check for matching device** finds it. New snapshots use a fingerprint of Homey's read-only IEEE address. Older snapshots without that fingerprint still support manual target selection. For devices that still have a tile, try Homey's own Repair option first.

1. If the original tile is missing, load the snapshot and check for a match. Make sure the original app is installed. Keep other nearby devices out of pairing mode.
2. Choose **Start Zigbee pairing with original driver** only when ready. This can open the Zigbee network. Keep the page open and put the original device into pairing mode when prompted. Flow Converter⁺ uses Homey's driver-specific filters and watches the device inventory. It requests closure on cancellation, after 90 seconds or after 18 seconds without status checks.
3. If guided pairing is unavailable or Homey ends the session, check the inventory before retrying. You can add the device through the original app in Homey and check again.
4. Review the matched device, settings and Flow counts before confirming. Multiple devices sharing an address, a different device class or a different driver block automatic recovery. For intentional hardware or driver replacements use the Converter separately.

## Converter

Use **Converter** to move device references from an old device ID to a replacement in Flows and Advanced Flows. It supports intentional replacements, re-paired devices, and Flows that still reference a deleted device ID.

### What it can do

- Replace one device UUID with another across Flows and Advanced Flows
- Preview changes with `Soft run` before applying anything
- Find deleted device IDs still referenced in flows
- Use one old-device search field for both active devices and pasted deleted UUIDs
- Warn when the old ID still exists as an active device
- Block accidental same-ID conversions
- Block class-mismatch conversions by default, with an override when you intentionally want it
- Map different capability IDs together to safely transition flows to different brands or device types
- Scope a run to selected flows or specific tokens only
- Show detailed result output, including affected flows and converted variable-token counts

### Repair modes

The app currently supports three repair modes:

1. `Standard replace`
   Replaces all matching old device ID references in the selected flow data.

2. `Unavailable cards only`
   Only touches cards that Homey currently treats as unavailable.

3. `Broken variables only`
   Only repairs broken variable droptokens in the format `homey:device:<id>|<capability>`.

### Typical workflow

1. Save an API key
2. If the old device was deleted, optionally open `Find deleted devices in flows` and scan for orphaned IDs
3. Enter or paste the old device in `Old Device`
4. Select or paste the replacement in `New Device`
5. Choose the repair mode
6. Keep `Soft run` enabled and run a preview first
7. Review the log output
8. Disable `Soft run` only when the preview looks correct
9. Confirm apply

### Advanced settings

`Enable advanced settings` reveals three extra tools designed for complex migrations:

- **Capability translating/mapping**: Allows you to translate specific capabilities from the old device to different capabilities on the new device (e.g., convert `button_up` to `button_1`). This is particularly useful when migrating to a device from a different brand that doesn't use the exact same capability IDs. Using this disables Custom Capability targeting to prevent conflicting rules.
- **Flow targeting**: Manually select specific flows to be processed by the converter. Unselected flows are skipped.
- **Capability targeting**: Shows a full capability list for the selected old device ID, allowing you to run replacements only on selected drop-tokens while leaving others alone. Entries unsupported by the new device are visible but not selectable.

These lists are dynamically populated against your Homey when advanced targeting is enabled.

### Safety guards

The app includes several protections:

- Same old/new ID is blocked
- Old active device is highlighted so direction mistakes are easier to catch
- Class mismatch is blocked by default in standard and unavailable modes
- Apply mode requires an extra confirmation step
- Flows that already contain both old and new IDs are reported in the log for review
- Strict 1:1 capability mapping prevents creating broken states where multiple new capabilities overwrite the same old functionality

### Notes about deleted devices

Deleted devices do not exist in the active device registry anymore, so they do not have a live device object.

That means:

- they can still be found by scanning flow references
- their UUID can still be used as the old device input
- their original device class is not available from Homey anymore

### Output and diagnostics

The log includes:

- total affected flows
- updated flows and advanced flows
- converted variable-token totals
- class mismatch warnings
- mixed old/new ID flow warnings
- broken-variable diagnostics when relevant

## Current Scope

This app targets:

- Homey Pro (local)
- apps using the `homey:manager:api` permission

## Author

late4marshmellow

## Thanks

Special thanks to Martijn Poppen for helping make the app happen.
