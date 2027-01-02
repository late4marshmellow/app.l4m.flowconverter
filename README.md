# Flow Converter⁺ for Homey

Flow Converter⁺ moves device references in your Flows and Advanced Flows when you replace or re-pair a device. Pick the old and new devices in the app settings on Homey Pro, preview the changes and update the affected Flows in one go. You can do this even if you already deleted the old device and never made a backup.

**Coming from Flow Converter 1.2.0?** Open **Converter** for the familiar device swap, deleted device search, Flow targeting and capability mapping. The settings now follow your repair mode, and the run button shows whether you’re previewing or applying changes. **Backup** and **Restore** are optional tools for saving device settings and reconnecting existing Flows after re-pairing.

## Connect to Homey

1. In the Homey Web App, open **Settings → API Keys** and choose **New API Key**.
2. Name the key **Flow Converter⁺** and enable **Manage Devices** and **Manage and Run Flows**.
3. Paste the key into the app’s **API key** section and save it.

The API key panel checks for missing and extra permissions when you save a key or open settings. If you need a replacement, create a new key in Homey with just the two permissions above. When you clear the saved key, the three tools are hidden until you save a key again. Backups stay in the library.

## Converter

### Replace or re-pair a device

1. Open **Converter** and leave **Repair mode** on **Standard replace** for a regular device swap.
2. In **Old device**, search by name or paste the old device ID. If the device is gone and you don’t know its ID, open **Find deleted devices in Flows**, choose **Scan now** and select a result.
3. In **New device**, choose the replacement you’ve added to Homey. Check the direction of the swap, especially if both devices are still active.
4. Choose **Device swap only** if the replacement uses the same capability IDs. If some IDs differ, use **Swap + capability mapping** and add the translations under **Enable advanced settings**.
5. Leave **Soft run (preview)** on and choose **Preview changes**. Check the **Activity log** for affected Flows, skipped Flows and variable token counts.
6. Once the preview looks right, turn off **Soft run (preview)**, choose **Apply changes**, then **Confirm Apply**. Check the results and test the affected Flows.

### Choose what to repair

| Repair mode | What changes | Available advanced settings |
| --- | --- | --- |
| **Standard replace** | Replaces device references according to the conversion mode below. | Flow targeting and, for modes that support it, capability mapping |
| **Unavailable cards only** | Replaces references only in Flow cards Homey reports as unavailable. | Flow targeting |
| **Broken variables only** | Repairs variable tokens the old device no longer provides when the replacement supports the same capability. | Flow targeting and capability targeting |

### Conversion modes for Standard replace

- **Device swap only** changes the device ID and keeps the original capability IDs.
- **Swap + capability mapping** also translates the variable tokens you map. For example, if a button uses `button_up` on the old device and `button_1` on the new one, add that pair under **Capability translating/mapping**.
- **Mapped capabilities only** opens the mapping controls automatically. Add at least one complete mapping. Only the variable tokens you map move to the replacement. Other references stay on the original device.

Mapping translates capability IDs in variable tokens. Check that the replacement supports the Flow cards you use, especially when switching brands.

### Limit a conversion

Turn on **Enable advanced settings** to see the tools available for the current mode. In **Mapped capabilities only**, these tools are already visible.

- **Flow targeting** limits any repair to the Flows you select. An empty selection includes all matching Flows.
- **Capability translating/mapping** pairs one old capability with one new capability. Choose a conversion mode that supports mapping to see this option.
- **Capability targeting** lists only broken variables the replacement supports. Choose a subset to repair, or leave the selection empty to include all of them.

Changing modes keeps your selections while the settings page is open. Only the options available in the current mode affect the run.

### Safety checks

- The replacement must exist in Homey and have a different ID from the old device.
- Converter skips Flows that already use both devices. Enable **Allow both old and new IDs in the same flow** only if you want to merge their references.
- **Standard replace** and **Unavailable cards only** check device classes when both are known. Use **Allow class mismatch** for an intentional change of device type. Homey can’t supply the class of a deleted device. **Broken variables only** checks capability support across device classes.
- When applying a mapping, Converter skips the entire Flow if it can’t resolve a capability in the scope of the conversion. Check the **Activity log** before retrying.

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

If you’ve already re-paired the device, choose **Refresh device list** and select its new Homey ID. The target must match the original driver and device class. When the old ID is missing, **Repair device references in existing Flows and Advanced Flows** is selected by default. Choose **Preview changes**, review the proposed updates and choose **Confirm restore**.

For a missing Zigbee device, start by checking for the original hardware. For a v2 backup with a saved camera URL, **Recreate missing virtual IP camera** is available when the Virtual IP Camera driver and the saved zone are present. If the camera is created and a later step fails, refresh the device list and select that camera to finish.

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

## Current Scope

This app targets:

- Homey Pro (local)
- apps using the `homey:manager:api` permission

## Author

late4marshmellow

## Thanks

Special thanks to Martijn Poppen for helping make the app happen.
