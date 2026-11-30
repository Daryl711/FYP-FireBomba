import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import AppNavigator from './src/navigation/AppNavigator';
import { AppProvider, useApp } from './src/context/AppContext';
import TutorialOverlay from './src/components/TutorialOverlay';
import { TutorialProvider } from './src/components/TutorialTarget';

// Renders the navigator plus the global first-launch tutorial overlay.
// Kept as a child of AppProvider so it can read tutorial state from context.
function AppContent() {
    const { tutorialVisible, closeTutorial, awaitingAssignment, roomAssignment } =
        useApp();
    return (
        <TutorialProvider>
            <AppNavigator />
            {/* The walkthrough points at the main tabs, which the waiting
                screen doesn't have; it shows once a room is assigned. It also
                waits for the first room check (roomAssignment === null), or it
                would flash over the splash before "unassigned" comes back. */}
            <TutorialOverlay
                visible={
                    tutorialVisible &&
                    roomAssignment !== null &&
                    !awaitingAssignment
                }
                onClose={closeTutorial}
            />
        </TutorialProvider>
    );
}

export default function App() {
    return (
        <SafeAreaProvider>
            <AppProvider>
                <AppContent />
            </AppProvider>
        </SafeAreaProvider>
    );
}
