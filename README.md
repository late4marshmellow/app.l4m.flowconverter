# Flow Converter for Homey

## Flow Converter Lab on the backup-restore branch

The Lab installs separately as `app.l4m.flowconverterlab`. Open **Backup & Restore**, select a device, and create a new snapshot. Check `savedSettingKeys` and any warnings before relying on a backup. Version 1 snapshots have no setting values. Back up an existing device again to capture supported values in version 2.

**Save on Homey** encrypts each new snapshot using an installation-specific key in the app's settings. Anyone with full access to those settings can also access the key. The library holds up to 50 snapshots of up to 64 KiB each. Keep a transfer code outside Homey before uninstalling or moving to another hub.

**Copy transfer code** produces a compressed, checksummed Base64 code. By default, anyone with the code can read the contents, including camera credentials. Enable password protection for an AES-256-GCM encrypted code. Store the password separately. Paste a code into the import field to validate and load it. Loading does not save or apply anything.

Preview changes against an existing compatible device, or choose **Recreate missing virtual IP camera** for an available Virtual IP Camera driver and a v2 snapshot with a saved URL. The saved zone must still exist. Check the target, settings and Flow counts before confirming. If a camera was created but a later step failed, refresh the list and select that camera to finish.

The Lab updates supported scalar settings and skips unsupported fields. It can reconnect saved references in existing Flows when the source is gone. It does not recreate deleted Flows, restore Insights or guarantee that a replacement supports every card. Verify playback and test affected Flows after recovery.

### Multiple devices

In **Backup & Restore → Multiple devices**, filter by name or ID, app, and technology. Each row shows its app and technology. **Select shown** selects every matching device and keeps any devices you selected before changing the filters. Review dependencies in the preview and choose whether to include accessible members.

Save a backup on Homey or copy a transfer code. A batch holds up to 512 devices and 4 MiB. You can also load an older single-device transfer code here. To remove a saved backup and its restore progress, select it under **Load a backup**, choose **Delete backup**, and confirm.

Open a batch restore to reuse originals or select their replacements. Settings changes require a preview and confirmation. During a multi-device restore, **Stop after this device** lets the current device finish and saves its progress. Reload the same saved backup to resume. Preview Flow repair separately after mapping devices. A Flow with an unresolved device is deferred until the device is available and mapped.

For supported discovery views, the Lab asks the original driver to find and verify a unique device. Pairing passwords entered here are used for the confirmed attempt. Use the original app for custom screens, OAuth, MFA, and app-level sign-in. For Z-Wave, complete inclusion and any security prompt in Homey before selecting the replacement. The Lab checks the driver and captured model fields and leaves radio topology and security settings with Homey.

The built-in Virtual Button and Virtual Socket use the software device offered by Homey’s standard pairing views. Select the missing device and inspect its original driver before previewing recreation. Review any existing tile with the same name and zone before retrying.

For a missing Z-Wave device, **Inspect original driver** opens a brief session to check the saved model against the driver’s wizard. When inspection finishes, open Add Device in Homey and follow that wizard to include the hardware.

**Z-Wave public test.** Physical inclusion and security prompts have not been tested. Feedback on Z-Wave pairing and restore is welcome.

Fresh Z-Wave backups record the recognized negotiated security class for comparison. The Lab requires the saved class or stronger before restoring to a replacement. Security credentials and network settings remain managed by Homey. Older backups without this evidence still use the driver and model checks.

Native Homey groups with a readable member list can be recreated after all members are ready. Use the original app to restore private configuration, such as an Advanced Virtual Device template or a third-party group’s member rules, then select the device in the Lab.

### Guided Zigbee recovery (experimental)

Create and save a fresh snapshot while the original device is still present. Verify **Check for matching device** finds it. New snapshots use a fingerprint of Homey's read-only IEEE address. Older snapshots without that fingerprint still support manual target selection. For devices that still have a tile, try Homey's own Repair option first.

1. If the original tile is missing, load the snapshot and check for a match. Make sure the original app is installed. Keep other nearby devices out of pairing mode.
2. Choose **Start Zigbee pairing with original driver** only when ready. This can open the Zigbee network. Keep the page open and put the original device into pairing mode when prompted. The Lab uses Homey's driver-specific filters and watches the device inventory. It requests closure on cancellation, after 90 seconds or after 18 seconds without status checks.
3. If guided pairing is unavailable or Homey ends the session, check the inventory before retrying. You can add the device through the original app in Homey and check again. The Lab will not delete a device that joined through the wrong driver.
4. Review the matched device, settings and Flow counts before confirming. Multiple devices sharing an address, a different device class or a different driver block automatic recovery. For intentional hardware or driver replacements use the Converter separately.

Flow Converter helps you migrate Homey Flows and Advanced Flows from one device ID to another.

It is designed for the common repair cases after replacing a device, re-pairing a device, or cleaning up flows that still reference an old or deleted UUID.

## What It Can Do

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

## Repair Modes

The app currently supports three repair modes:

1. `Standard replace`
   Replaces all matching old device ID references in the selected flow data.

2. `Unavailable cards only`
   Only touches cards that Homey currently treats as unavailable.

3. `Broken variables only`
   Only repairs broken variable droptokens in the format `homey:device:<id>|<capability>`.

## API Key Requirement

The app needs a user API key to update flows.

Without a saved API key:

- the API key section stays visible
- the rest of the converter UI stays hidden

### Create an API Key

In the Homey Web App:

1. Open `Settings -> API Keys`
2. Create a new key
3. Enable only these permissions:
   - `Flows`
   - `Devices`
4. Paste the key into this app's API key section

## Typical Workflow

1. Save an API key
2. If the old device was deleted, optionally open `Find deleted devices in flows` and scan for orphaned IDs
3. Enter or paste the old device in `Old Device`
4. Select or paste the replacement in `New Device`
5. Choose the repair mode
6. Keep `Soft run` enabled and run a preview first
7. Review the log output
8. Disable `Soft run` only when the preview looks correct
9. Confirm apply

## Advanced Settings

`Enable advanced settings` reveals three extra tools designed for complex migrations:

- **Capability translating/mapping**: Allows you to translate specific capabilities from the old device to different capabilities on the new device (e.g., convert `button_up` to `button_1`). This is particularly useful when migrating to a device from a different brand that doesn't use the exact same capability IDs. Using this disables Custom Capability targeting to prevent conflicting rules.
- **Flow targeting**: Manually select specific flows to be processed by the converter. Unselected flows are skipped.
- **Capability targeting**: Shows a full capability list for the selected old device ID, allowing you to run replacements only on selected drop-tokens while leaving others alone. Entries unsupported by the new device are visible but not selectable.

These lists are dynamically populated against your Homey when advanced targeting is enabled.

## Safety Guards

The app includes several protections:

- Same old/new ID is blocked
- Old active device is highlighted so direction mistakes are easier to catch
- Class mismatch is blocked by default in standard and unavailable modes
- Apply mode requires an extra confirmation step
- Flows that already contain both old and new IDs are reported in the log for review
- Strict 1:1 capability mapping prevents creating broken states where multiple new capabilities overwrite the same old functionality

## Notes About Deleted Devices

Deleted devices do not exist in the active device registry anymore, so they do not have a live device object.

That means:

- they can still be found by scanning flow references
- their UUID can still be used as the old device input
- their original device class is not available from Homey anymore

## Output and Diagnostics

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
